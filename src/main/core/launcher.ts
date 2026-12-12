import { ChildProcess, spawn } from 'child_process'
import { randomBytes } from 'crypto'
import { writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { setTimeout as delay } from 'timers/promises'
import { parseAgeSecretKeys } from '../utils/age'
import { dataDir } from '../utils/dirs'
import { managerLogger } from '../utils/logger'
import { controllerCliArgs, type ControllerEndpoint } from './controller'
import {
  defaultHelperClient,
  type HelperClient,
  type HelperCoreName,
  type HelperSessionInfo
} from './helperClient'

export interface CoreLeaseEvents {
  onOutputChunk?: (stream: 'stdout' | 'stderr', chunk: Buffer | string) => void
  onOutputLine?: (stream: 'stdout' | 'stderr', line: string) => void
  onError?: (error: Error) => void
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void
}

export interface CoreStopOptions {
  force?: boolean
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

export interface HelperCoreLaunchParams {
  coreName: HelperCoreName
  workDir: string
  safePath?: string
  ageSecretKey?: string
  client?: HelperClient
}

function createHelperCoreLease(
  client: HelperClient,
  sessionId: string,
  pid: number,
  controller: ControllerEndpoint,
  initialAfter = 0
): CoreProcessLease {
  let running = true
  let stopEventStream: (() => void) | null = null

  const closeStream = (): void => {
    stopEventStream?.()
    stopEventStream = null
  }

  return {
    owner: 'helper',
    pid,
    controller,
    isRunning() {
      return running
    },
    subscribe(events: CoreLeaseEvents): () => void {
      closeStream()
      let unsubscribed = false
      let exitNotified = false

      const notifyExitOnce = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (exitNotified || unsubscribed) return
        exitNotified = true
        events.onExit?.(code, signal)
      }

      const abortStream = (): void => {
        abort()
        if (stopEventStream === unsubscribe) {
          stopEventStream = null
        }
      }

      const abort = client.streamEvents(sessionId, {
        after: initialAfter,
        onEvent: (ev) => {
          if (ev.type === 'stdout') {
            events.onOutputLine?.('stdout', ev.line ?? '')
          } else if (ev.type === 'stderr') {
            events.onOutputLine?.('stderr', ev.line ?? '')
          } else if (ev.type === 'exit') {
            running = false
            abortStream()
            notifyExitOnce(ev.code ?? null, (ev.signal as NodeJS.Signals | undefined) ?? null)
          }
        },
        onError: (err) => {
          running = false
          const wasUnsubscribed = unsubscribed
          abortStream()
          if (wasUnsubscribed) return
          events.onError?.(err)
          notifyExitOnce(null, null)
        }
      })
      const unsubscribe = (): void => {
        unsubscribed = true
        abortStream()
      }
      stopEventStream = unsubscribe
      return unsubscribe
    },
    async stop(options: CoreStopOptions = {}): Promise<void> {
      running = false
      closeStream()
      const stopTimeoutMs = Math.max(options.timeoutMs ?? 4500, 4500)
      try {
        await client.stop(sessionId, Boolean(options.force), stopTimeoutMs)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (code === 'ENOENT' || code === 'ECONNREFUSED') {
          return
        }
        throw error
      }
    },
    async detach(): Promise<boolean> {
      await client.detach(sessionId)
      closeStream()
      running = false
      return true
    }
  }
}

export async function launchHelperCore(params: HelperCoreLaunchParams): Promise<CoreProcessLease> {
  const client = params.client ?? defaultHelperClient
  const sessionId = randomBytes(16).toString('hex')
  const normalizedAgeKey = parseAgeSecretKeys(params.ageSecretKey).join('\n') || undefined
  const started = await client.start({
    sessionId,
    coreName: params.coreName,
    workDir: params.workDir,
    safePath: params.safePath,
    ageSecretKey: normalizedAgeKey
  })
  return createHelperCoreLease(client, started.sessionId, started.pid, started.controller)
}

export async function attachHelperCore(
  session: HelperSessionInfo,
  client: HelperClient = defaultHelperClient
): Promise<CoreProcessLease> {
  const attached = await client.attach(session.sessionId)
  return createHelperCoreLease(
    client,
    attached.sessionId,
    attached.pid,
    attached.controller,
    attached.lastSeq ?? 0
  )
}
