import { execFile } from 'child_process'
import { promisify } from 'util'
import { readdir, rm } from 'fs/promises'
import { existsSync } from 'fs'
import path from 'path'
import { managerLogger } from '../utils/logger'
import { mihomoCoreDir, specificCoreDir } from '../utils/dirs'
import { getAxios } from './mihomoApi'

const execFilePromise = promisify(execFile)

// 常量
const CORE_READY_MAX_RETRIES = 30
const CORE_READY_RETRY_INTERVAL_MS = 100
// 开机/繁忙机器枚举进程可能超 3 秒，超时会漏掉提权内核（#2322）
export const WINDOWS_PROCESS_SCAN_TIMEOUT = 10000
const windowsCoreExecutables = [
  'mihomo.exe',
  'mihomo-alpha.exe',
  'mihomo-smart.exe',
  'mihomo-specific.exe'
]

export async function cleanupSocketFile(): Promise<void> {
  if (process.platform === 'win32') {
    await cleanupWindowsNamedPipes()
  } else {
    await cleanupUnixSockets()
  }
}

// thorough=true 走 PowerShell 慢路径，仅在外部控制器监听冲突时使用
export async function cleanupWindowsNamedPipes(thorough = false): Promise<void> {
  let pending: number[] = []
  try {
    const pids = await findWindowsCorePids(thorough ? 5000 : 1500)
    if (pids.length === 0) return

    managerLogger.info(`Found potential pipe-blocking core processes: ${pids.join(',')}`)
    pending = pids.filter(terminateProcess)
  } catch (error) {
    managerLogger.warn('Windows named pipe cleanup failed:', error)
  }

  const deadline = Date.now() + 3000
  while (pending.length) {
    pending = pending.filter(isPidAlive)
    if (!pending.length) return
    if (Date.now() >= deadline) {
      throw new Error(`Core processes still running after termination: ${pending.join(',')}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

// 从 `tasklist /FO CSV /NH` 的输出里找出内核进程。tasklist 会列出所有会话的进程，其他已登录用户
// 会话里的内核不属于本应用：读不到它的 Path 不代表它是高权限内核，也不应该被结束。
// 会话 0（服务）不属于任何登录用户，仍然保留。
export function parseWindowsCorePids(stdout: string): number[] {
  const processes: { image: string; pid: number; session?: string }[] = []
  for (const line of stdout.split('\n')) {
    const match = line.match(/^"([^"]+)","(\d+)"(?:,"[^"]*","(\d+)")?/)
    if (!match) continue
    const pid = parseInt(match[2], 10)
    if (!isNaN(pid)) processes.push({ image: match[1].toLowerCase(), pid, session: match[3] })
  }

  const ownSession = processes.find(({ pid }) => pid === process.pid)?.session
  return processes
    .filter(
      ({ image, pid, session }) =>
        windowsCoreExecutables.includes(image) &&
        pid !== process.pid &&
        (ownSession === undefined ||
          session === undefined ||
          session === ownSession ||
          session === '0')
    )
    .map(({ pid }) => pid)
}

async function findWindowsCorePids(timeout: number): Promise<number[]> {
  const { stdout } = await execFilePromise('tasklist', ['/FO', 'CSV', '/NH'], {
    windowsHide: true,
    timeout,
    maxBuffer: 4 * 1024 * 1024
  })

  const candidates = parseWindowsCorePids(stdout)
  if (candidates.length === 0) return []

  let processInfo = ''
  try {
    const result = await execFilePromise(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Process -Id ${candidates.join(',')} -ErrorAction SilentlyContinue | Select-Object Id,Path | ConvertTo-Json -Compress`
      ],
      { windowsHide: true, timeout: timeout + 2500, maxBuffer: 4 * 1024 * 1024 }
    )
    processInfo = result.stdout.trim()
  } catch (error) {
    managerLogger.warn('Failed to inspect core process paths:', error)
    return candidates
  }
  if (!processInfo) return []

  let parsed: unknown
  try {
    parsed = JSON.parse(processInfo)
  } catch (error) {
    managerLogger.warn('Failed to parse core process paths:', error)
    return candidates
  }

  const corePaths = windowsCoreExecutables.map((name) =>
    path.win32
      .resolve(name === 'mihomo-specific.exe' ? specificCoreDir() : mihomoCoreDir(), name)
      .toLowerCase()
  )
  const pids: number[] = []
  for (const proc of Array.isArray(parsed) ? parsed : [parsed]) {
    const { Id: pid, Path: exePath } = (proc ?? {}) as { Id?: unknown; Path?: unknown }
    if (typeof pid !== 'number' || !candidates.includes(pid)) continue
    if (typeof exePath !== 'string' || !exePath) {
      pids.push(pid)
    } else if (corePaths.includes(path.win32.resolve(exePath).toLowerCase())) {
      pids.push(pid)
    }
  }
  return pids
}

function terminateProcess(pid: number): boolean {
  try {
    process.kill(pid, 0)
    process.kill(pid, 'SIGTERM')
    managerLogger.info(`Sent SIGTERM to process ${pid} to free pipe`)
    return true
  } catch (error: unknown) {
    if ((error as { code?: string })?.code !== 'ESRCH') {
      managerLogger.warn(`Failed to terminate process ${pid}:`, error)
    }
    return false
  }
}

// Best-effort check whether a PID is still alive without actually killing it.
// process.kill(pid, 0) throws ESRCH when the process is gone and EPERM when
// it is alive but owned by another user (we treat that as "alive, don't touch").
export function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    // EPERM etc: assume alive so we err on the side of NOT deleting a live socket.
    return true
  }
}

export async function cleanupUnixSockets(): Promise<void> {
  const uid = process.getuid?.() ?? 'user'

  // Legacy fixed socket paths from older releases. These never contain a PID
  // and are safe to remove unconditionally if they exist.
  const legacyPaths = [
    '/tmp/mihomo-party.sock',
    '/tmp/mihomo-party-admin.sock',
    `/tmp/mihomo-party-${uid}.sock`
  ]

  for (const socketPath of legacyPaths) {
    try {
      if (existsSync(socketPath)) {
        await rm(socketPath)
        managerLogger.info(`Cleaned up legacy socket file: ${socketPath}`)
      }
    } catch (error) {
      managerLogger.warn(`Failed to cleanup socket file ${socketPath}:`, error)
    }
  }

  // Current getMihomoIpcPath() produces /tmp/mihomo-party-<uid>-<pid>.sock,
  // where <pid> is the parent Electron main-process PID. Previous versions
  // never garbage-collected these when the parent exited, so /tmp accumulates
  // one file per historical session. Sweep them now, but ONLY delete files
  // whose parent PID is no longer running to avoid nuking a sibling instance
  // (another Party window from a different user, an admin-elevated session,
  // etc.) that legitimately owns its own socket.
  const currentPrefix = `mihomo-party-${uid}-`
  try {
    const entries = await readdir('/tmp')
    for (const name of entries) {
      if (!name.startsWith(currentPrefix) || !name.endsWith('.sock')) continue
      const pidPart = name.slice(currentPrefix.length, -'.sock'.length)
      const pid = parseInt(pidPart, 10)
      if (!Number.isFinite(pid)) continue
      // Do not touch our own socket.
      if (pid === process.pid) continue
      if (isPidAlive(pid)) continue
      const socketPath = `/tmp/${name}`
      try {
        await rm(socketPath)
        managerLogger.info(`Cleaned up stale per-PID socket: ${socketPath}`)
      } catch (error) {
        managerLogger.warn(`Failed to cleanup socket file ${socketPath}:`, error)
      }
    }
  } catch (error) {
    // ENOENT on /tmp is impossible, EPERM/EACCES worth logging but not fatal.
    managerLogger.warn('Failed to enumerate /tmp for stale sockets:', error)
  }
}

export async function waitForCoreReady(): Promise<void> {
  for (let i = 0; i < CORE_READY_MAX_RETRIES; i++) {
    try {
      const axios = await getAxios(true)
      await axios.get('/')
      managerLogger.info(
        `Core ready after ${i + 1} attempts (${(i + 1) * CORE_READY_RETRY_INTERVAL_MS}ms)`
      )
      return
    } catch {
      if (i === 0) {
        managerLogger.info('Waiting for core to be ready...')
      }

      if (i === CORE_READY_MAX_RETRIES - 1) {
        throw new Error(
          `Core not ready after ${CORE_READY_MAX_RETRIES} attempts (${CORE_READY_MAX_RETRIES * CORE_READY_RETRY_INTERVAL_MS}ms)`
        )
      }

      await new Promise((resolve) => setTimeout(resolve, CORE_READY_RETRY_INTERVAL_MS))
    }
  }
}

function normalizeProcessName(name: string): string {
  return name
    .trim()
    .replace(/\.exe$/i, '')
    .toLowerCase()
}

async function processNameMatches(
  pid: number,
  expectedNames: readonly string[],
  timeout = 1000
): Promise<boolean> {
  try {
    let processName = ''
    if (process.platform === 'win32') {
      const { stdout } = await execFilePromise(
        'tasklist',
        ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
        { windowsHide: true, timeout }
      )
      const match = stdout.match(/^"([^"]+)","(\d+)"/m)
      if (!match || parseInt(match[2], 10) !== pid) return false
      processName = match[1]
    } else {
      const nameField = process.platform === 'darwin' ? 'ucomm=' : 'comm='
      const { stdout } = await execFilePromise('ps', ['-p', `${pid}`, '-o', nameField], {
        timeout
      })
      processName = stdout.trim().split(/\r?\n/, 1)[0] || ''
    }

    const normalizedName = normalizeProcessName(processName)
    return expectedNames.some((name) => normalizeProcessName(name) === normalizedName)
  } catch {
    return false
  }
}

export async function verifyProcessOwner(
  pid: number,
  expectedNames: readonly string[]
): Promise<boolean> {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  return processNameMatches(pid, expectedNames)
}

// Windows 上非管理员进程对提权进程发信号（包括探测用的 signal 0）会得到 EPERM：进程还在，只是本进程管不了。
// verifyProcessOwner 把它当成已退出，轻量模式留下的提权内核因此被当成「不是内核」跳过（#2322）
export async function isInaccessibleCoreProcess(pid: number): Promise<boolean> {
  if (process.platform !== 'win32') return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false
  }
  // 只在 EPERM 时才会走到这里；与全量进程扫描共用超时，避免繁忙机器漏判
  return processNameMatches(pid, windowsCoreExecutables, WINDOWS_PROCESS_SCAN_TIMEOUT)
}
