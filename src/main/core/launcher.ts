import { ChildProcess, spawn } from 'child_process'
import { writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { setTimeout as delay } from 'timers/promises'
import { parseAgeSecretKeys } from '../utils/age'
import { dataDir } from '../utils/dirs'
import { managerLogger } from '../utils/logger'
import { controllerCliArgs, type ControllerEndpoint } from './controller'

export interface CoreLeaseEvents {
  onOutputChunk?: (stream: 'stdout' | 'stderr', chunk: Buffer | string) => void
  onOutputLine?: (stream: 'stdout' | 'stderr', line: string) => void
  onError?: (error: Error) => void
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void
}

export interface CoreStopOptions {
  keepWatchdog?: boolean
  timeoutMs?: number
}

export interface CoreProcessLease {
  readonly owner: 'direct' | 'helper'
  readonly pid: number | undefined
  readonly controller: ControllerEndpoint
  isRunning(): boolean
  subscribe(events: CoreLeaseEvents): () => void
  stop(options?: CoreStopOptions): Promise<void>
  detach(): Promise<boolean>
}

export interface DirectCoreLaunchParams {
  corePath: string
  workDir: string
  safePath?: string
  controller: ControllerEndpoint
  cpuPriority: string
  ageSecretKey?: string
  detached: boolean
  postUpCommand?: string
  postDownCommand?: string
}

export function buildCoreEnv(safePath?: string, ageSecretKey?: string): NodeJS.ProcessEnv {
  const env = { ...process.env }
  const normalizedAgeSecretKey = parseAgeSecretKeys(ageSecretKey).join('\n')
  if (normalizedAgeSecretKey) {
    env.CLASH_AGE_SECRET_KEY = normalizedAgeSecretKey
  }
  if (!safePath) return env

  const existingSafePaths = env.SAFE_PATHS?.split(path.delimiter).filter(Boolean) ?? []
  env.SAFE_PATHS = existingSafePaths.includes(safePath)
    ? existingSafePaths.join(path.delimiter)
    : [...existingSafePaths, safePath].join(path.delimiter)
  return env
}

function startLinuxProcessWatchdog(corePid: number): (() => void) | null {
  if (process.platform !== 'linux') return null

  let active = true
  const watchdogProcess = spawn(
    'sh',
    ['-c', 'cat >/dev/null; kill -9 "$1" 2>/dev/null', 'mihomo-core-watchdog', `${corePid}`],
    {
      stdio: ['pipe', 'ignore', 'ignore'],
      detached: true
    }
  )

  const watchdogStdin = watchdogProcess.stdin as typeof watchdogProcess.stdin & {
    unref?: () => void
  }
  watchdogStdin.unref?.()
  watchdogProcess.unref()

  const stopWatchdog = (): void => {
    if (!active) return
    active = false
    if (watchdogProcess.pid) {
      try {
        process.kill(-watchdogProcess.pid, 'SIGKILL')
      } catch {
        // The watchdog has already exited.
      }
    }
    watchdogProcess.stdin?.destroy()
  }

  watchdogProcess.once('error', (error) => {
    active = false
    watchdogProcess.stdin?.destroy()
    managerLogger.warn('Failed to start core process watchdog', error)
  })
  watchdogProcess.once('exit', (code, signal) => {
    if (!active) return
    active = false
    managerLogger.warn(
      `Core process watchdog exited unexpectedly, code: ${code}, signal: ${signal}`
    )
  })

  return stopWatchdog
}

export function launchDirectCore(params: DirectCoreLaunchParams): CoreProcessLease {
  const {
    corePath,
    workDir,
    safePath,
    controller,
    cpuPriority,
    ageSecretKey,
    detached,
    postUpCommand,
    postDownCommand
  } = params

  const args = ['-d', workDir, ...controllerCliArgs(controller)]
  if (postUpCommand && postDownCommand) {
    args.push('-post-up', postUpCommand, '-post-down', postDownCommand)
  }

  const proc = spawn(corePath, args, {
    detached,
    stdio: detached ? 'ignore' : undefined,
    env: buildCoreEnv(safePath, ageSecretKey)
  })

  if (process.platform === 'win32' && proc.pid) {
    os.setPriority(
      proc.pid,
      os.constants.priority[cpuPriority as keyof typeof os.constants.priority]
    )
  }

  let stopWatchdog = !detached && proc.pid ? startLinuxProcessWatchdog(proc.pid) : null
  let activeUnsubscribe: (() => void) | null = null

  const cleanupWatchdog = (): void => {
    stopWatchdog?.()
    stopWatchdog = null
  }

  if (detached) {
    proc.unref()
  }

  const isProcessRunning = (child: ChildProcess): boolean =>
    !child.killed && child.exitCode === null && child.signalCode === null

  return {
    owner: 'direct',
    get pid() {
      return proc.pid
    },
    controller,
    isRunning() {
      return isProcessRunning(proc)
    },
    subscribe(events: CoreLeaseEvents): () => void {
      activeUnsubscribe?.()

      const onStdout = (data: Buffer | string): void => {
        events.onOutputChunk?.('stdout', data)
      }
      const onStderr = (data: Buffer | string): void => {
        events.onOutputChunk?.('stderr', data)
      }
      const onError = (error: Error): void => {
        events.onError?.(error)
      }
      const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
        cleanupWatchdog()
        events.onExit?.(code, signal)
      }

      proc.stdout?.on('data', onStdout)
      proc.stderr?.on('data', onStderr)
      proc.once('error', onError)
      proc.on('close', onClose)

      const unsubscribe = (): void => {
        proc.stdout?.off('data', onStdout)
        proc.stderr?.off('data', onStderr)
        proc.off('error', onError)
        proc.off('close', onClose)
        if (activeUnsubscribe === unsubscribe) {
          activeUnsubscribe = null
        }
      }

      activeUnsubscribe = unsubscribe
      return unsubscribe
    },
    async stop(options: CoreStopOptions = {}): Promise<void> {
      const { keepWatchdog = false, timeoutMs = 3000 } = options
      activeUnsubscribe?.()
      proc.removeAllListeners()

      if (!keepWatchdog) {
        cleanupWatchdog()
      }

      if (isProcessRunning(proc)) {
        try {
          proc.kill('SIGINT')
        } catch (error) {
          managerLogger.warn(`Failed to send SIGINT to core PID ${proc.pid ?? 'unknown'}`, error)
        }
      }

      const waitForExit = async (): Promise<boolean> => {
        const deadline = Date.now() + timeoutMs
        while (proc.exitCode === null && proc.signalCode === null && Date.now() < deadline) {
          await delay(50)
        }
        return proc.exitCode !== null || proc.signalCode !== null
      }

      if (await waitForExit()) {
        cleanupWatchdog()
        return
      }

      managerLogger.warn(
        `Core PID ${proc.pid ?? 'unknown'} did not exit after SIGINT; sending SIGKILL`
      )
      proc.kill('SIGKILL')
      if (!(await waitForExit())) {
        throw new Error(`Core PID ${proc.pid ?? 'unknown'} is still running after SIGKILL`)
      }
      cleanupWatchdog()
    },
    async detach(): Promise<boolean> {
      cleanupWatchdog()
      proc.unref()
      if (!proc.pid) return false
      await writeFile(path.join(dataDir(), 'core.pid'), proc.pid.toString())
      return true
    }
  }
}
