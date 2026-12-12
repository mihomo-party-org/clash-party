import { execFile, spawn } from 'child_process'
import { createHash, randomUUID } from 'crypto'
import { existsSync } from 'fs'
import { lstat, readFile } from 'fs/promises'
import path from 'path'
import { promisify } from 'util'
import { createWindow, mainWindow, showMainWindow } from '../window'
import type { HelperCoreName } from './helperClient'

const execFilePromise = promisify(execFile)

const SYSTEM_BIN_DIRS = ['/usr/sbin', '/sbin', '/usr/bin', '/bin']
const PKEXEC_TIMEOUT_MS = 120000
const SUDO_TIMEOUT_MS = 60000

export const BLESSED_STATE_DIR = '/var/lib/clash-party'
export const BLESSED_HELPER_PATH = `${BLESSED_STATE_DIR}/clash-party-helper`
export const BLESSED_CORES_DIR = `${BLESSED_STATE_DIR}/cores`

export function blessedCorePath(core: HelperCoreName): string {
  return `${BLESSED_CORES_DIR}/${core}`
}

const sha256StatCache = new Map<string, { sig: string; sha256: string }>()

export class ElevationCancelledError extends Error {
  constructor(message = 'Authentication cancelled') {
    super(message)
    this.name = 'ElevationCancelledError'
  }
}

export function isElevationCancelledError(error: unknown): boolean {
  return (
    error instanceof ElevationCancelledError ||
    (error instanceof Error &&
      (error.name === 'ElevationCancelledError' ||
        error.message.includes('Authentication cancelled')))
  )
}

export interface SudoPasswordPromptRequest {
  requestId: string
  command: string
}

type SudoPasswordPromptHandler = (request: SudoPasswordPromptRequest) => Promise<string | null>

const pendingSudoPrompts = new Map<string, (password: string | null) => void>()
let customPromptHandler: SudoPasswordPromptHandler | null = null

export function setSudoPasswordPromptHandler(handler: SudoPasswordPromptHandler | null): void {
  customPromptHandler = handler
}

export function submitSudoPassword(requestId: string, password: string | null): boolean {
  if (typeof requestId !== 'string' || (password !== null && typeof password !== 'string')) {
    return false
  }
  const resolve = pendingSudoPrompts.get(requestId)
  if (!resolve) return false
  pendingSudoPrompts.delete(requestId)
  resolve(password)
  return true
}

async function defaultSudoPasswordPrompt(
  request: SudoPasswordPromptRequest
): Promise<string | null> {
  if (!mainWindow || mainWindow.isDestroyed()) {
    try {
      await createWindow()
    } catch {
      return null
    }
  }
  const win = mainWindow
  if (!win || win.isDestroyed()) {
    return null
  }
  showMainWindow()

  return new Promise<string | null>((resolve) => {
    const cleanup = (): void => {
      clearTimeout(timer)
      win.off('closed', onWindowGone)
      if (!win.isDestroyed()) {
        win.webContents.off('render-process-gone', onWindowGone)
      }
    }

    const settle = (password: string | null): void => {
      pendingSudoPrompts.delete(request.requestId)
      cleanup()
      resolve(password)
    }

    const onWindowGone = (): void => {
      settle(null)
    }

    const timer = setTimeout(() => {
      settle(null)
    }, SUDO_TIMEOUT_MS + 5000)

    pendingSudoPrompts.set(request.requestId, settle)
    win.once('closed', onWindowGone)
    win.webContents.once('render-process-gone', onWindowGone)
    win.webContents.send('sudoPasswordPrompt', request)
  })
}

function resolveSystemBinary(name: string): string {
  for (const dir of SYSTEM_BIN_DIRS) {
    const candidate = path.posix.join(dir, name)
    if (existsSync(candidate)) {
      return candidate
    }
  }
  return name
}

function extractExitCode(error: unknown): number | string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    return (error as { code?: number | string }).code
  }
  return undefined
}

function extractStderr(error: unknown): string {
  if (error && typeof error === 'object' && 'stderr' in error) {
    const stderr = (error as { stderr?: unknown }).stderr
    if (typeof stderr === 'string' && stderr.trim()) {
      return stderr.trim()
    }
  }
  return error instanceof Error ? error.message : String(error)
}

function runSudoWithPassword(
  sudoBin: string,
  command: string,
  args: string[],
  password: string
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const proc = spawn(sudoBin, ['-S', '-p', '', '--', command, ...args], {
      stdio: ['pipe', 'ignore', 'pipe']
    })

    let stderr = ''
    let settled = false
    const finish = (err?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve()
    }

    const timer = setTimeout(() => {
      proc.kill('SIGKILL')
      finish(new Error(`sudo timed out after ${SUDO_TIMEOUT_MS}ms`))
    }, SUDO_TIMEOUT_MS)

    proc.stdin.on('error', () => {})
    proc.stderr.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString()
    })

    proc.once('error', (err) => finish(err))

    proc.once('close', (code) => {
      if (code === 0) {
        finish()
        return
      }
      finish(new Error(stderr.trim() || `sudo exited with code ${code ?? 'unknown'}`))
    })

    proc.stdin.write(`${password}\n`)
    proc.stdin.end()
  })
}

export async function runElevatedLinuxCommand(command: string, args: string[]): Promise<void> {
  const pkexecBin = resolveSystemBinary('pkexec')
  try {
    await execFilePromise(pkexecBin, [command, ...args], { timeout: PKEXEC_TIMEOUT_MS })
    return
  } catch (error) {
    const code = extractExitCode(error)
    if (code === 126) {
      throw new ElevationCancelledError()
    }
    if (code !== 'ENOENT' && code !== 127) {
      throw new Error(extractStderr(error))
    }
  }

  const sudoBin = resolveSystemBinary('sudo')
  let nonInteractiveError: unknown
  try {
    await execFilePromise(sudoBin, ['-n', '--', command, ...args], { timeout: 30000 })
    return
  } catch (error) {
    if (extractExitCode(error) === 'ENOENT') {
      throw new Error('Neither pkexec nor sudo is available for privilege elevation')
    }
    nonInteractiveError = error
  }

  // If `sudo -n true` succeeds, credentials are already cached and `command` itself failed.
  const credentialsCached = await execFilePromise(sudoBin, ['-n', 'true'], { timeout: 5000 })
    .then(() => true)
    .catch(() => false)
  if (credentialsCached) {
    throw new Error(extractStderr(nonInteractiveError))
  }

  const prompt = customPromptHandler ?? defaultSudoPasswordPrompt
  const displayCommand = [command, ...args].join(' ')
  const password = await prompt({ requestId: randomUUID(), command: displayCommand })
  if (password === null) {
    throw new ElevationCancelledError()
  }

  await runSudoWithPassword(sudoBin, command, args, password)
}

export async function isRootOwnedSecureBinary(targetPath: string): Promise<boolean> {
  try {
    const normalized = path.posix.resolve(targetPath)
    const fileStat = await lstat(normalized)
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) return false
    if (fileStat.uid !== 0) return false
    if ((fileStat.mode & 0o6022) !== 0 || (fileStat.mode & 0o111) === 0) return false

    let current = path.posix.dirname(normalized)
    while (true) {
      const dirStat = await lstat(current)
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return false
      if (dirStat.uid !== 0 || (dirStat.mode & 0o022) !== 0) return false
      const parent = path.posix.dirname(current)
      if (parent === current) break
      current = parent
    }
    return true
  } catch {
    return false
  }
}

async function sha256ForStat(
  filePath: string,
  fileStat: { dev?: number; ino?: number; size?: number; mtimeMs?: number }
): Promise<string> {
  const hasStatIdentity =
    typeof fileStat.ino === 'number' &&
    typeof fileStat.size === 'number' &&
    typeof fileStat.mtimeMs === 'number'
  const sig = `${fileStat.dev ?? 0}:${fileStat.ino ?? 0}:${fileStat.size ?? 0}:${fileStat.mtimeMs ?? 0}`
  if (hasStatIdentity) {
    const cached = sha256StatCache.get(filePath)
    if (cached && cached.sig === sig) {
      return cached.sha256
    }
  }
  const content = await readFile(filePath)
  const sha256 = createHash('sha256').update(content).digest('hex')
  if (hasStatIdentity) {
    if (sha256StatCache.size >= 16) {
      sha256StatCache.clear()
    }
    sha256StatCache.set(filePath, { sig, sha256 })
  }
  return sha256
}

export async function isBinaryBlessed(sourcePath: string, blessedPath: string): Promise<boolean> {
  try {
    if (!(await isRootOwnedSecureBinary(blessedPath))) {
      return false
    }
    const [sourceStat, blessedStat] = await Promise.all([lstat(sourcePath), lstat(blessedPath)])
    if (
      !sourceStat.isFile() ||
      sourceStat.isSymbolicLink() ||
      !blessedStat.isFile() ||
      blessedStat.isSymbolicLink()
    ) {
      return false
    }
    if (
      typeof sourceStat.size === 'number' &&
      typeof blessedStat.size === 'number' &&
      (sourceStat.size <= 0 || sourceStat.size !== blessedStat.size)
    ) {
      return false
    }
    const [sourceHash, blessedHash] = await Promise.all([
      sha256ForStat(sourcePath, sourceStat),
      sha256ForStat(blessedPath, blessedStat)
    ])
    return sourceHash === blessedHash
  } catch {
    return false
  }
}
