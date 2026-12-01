import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { gzipSync } from 'zlib'
import AdmZip from 'adm-zip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let testDir = ''

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  stopCore: vi.fn()
}))

vi.mock('./chromeRequest', () => ({ get: mocks.get }))
vi.mock('../core/manager', () => ({ stopCore: mocks.stopCore }))
vi.mock('../config', () => ({ getAppConfig: () => Promise.resolve({ githubProxy: 'direct' }) }))
vi.mock('./dirs', () => ({
  specificCoreDir: () => join(testDir, 'data', 'cores'),
  mihomoCoreDir: () => join(testDir, 'bundle', 'sidecar')
}))
vi.mock('./logger', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() })
}))

const isWin = process.platform === 'win32'
const coreFile = `mihomo-specific${isWin ? '.exe' : ''}`

function archive(content: string): Buffer {
  if (!isWin) return gzipSync(Buffer.from(content))
  const zip = new AdmZip()
  zip.addFile(`mihomo-windows-amd64-compatible.exe`, Buffer.from(content))
  return zip.toBuffer()
}

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), 'mihomo-party-github-test-'))
  // the bundled sidecar is read-only for the user (root-owned app bundle on macOS/Linux)
  const bundle = join(testDir, 'bundle', 'sidecar')
  mkdirSync(bundle, { recursive: true })
  chmodSync(bundle, 0o555)
  vi.clearAllMocks()
})

afterEach(() => {
  chmodSync(join(testDir, 'bundle', 'sidecar'), 0o755)
  rmSync(testDir, { recursive: true, force: true })
})

describe('installMihomoCore (#1269)', () => {
  it('installs into the user data directory even though the bundled sidecar is read-only', async () => {
    mocks.get.mockResolvedValue({ status: 200, data: archive('core v1.19.24') })
    const { installMihomoCore } = await import('./github')

    await installMihomoCore('v1.19.24')

    const coreDir = join(testDir, 'data', 'cores')
    expect(readFileSync(join(coreDir, coreFile), 'utf8')).toBe('core v1.19.24')
    // the downloaded archive is removed afterwards
    expect(readdirSync(coreDir)).toEqual([coreFile])
    expect(readdirSync(join(testDir, 'bundle', 'sidecar'))).toEqual([])
    expect(mocks.stopCore).not.toHaveBeenCalled()
  })

  it('stops the running core before replacing an installed one', async () => {
    mocks.get.mockResolvedValue({ status: 200, data: archive('core v1.19.24') })
    const { installMihomoCore } = await import('./github')
    await installMihomoCore('v1.19.24')

    mocks.get.mockResolvedValue({ status: 200, data: archive('core v1.19.25') })
    await installMihomoCore('v1.19.25')

    expect(mocks.stopCore).toHaveBeenCalledWith(true)
    expect(readFileSync(join(testDir, 'data', 'cores', coreFile), 'utf8')).toBe('core v1.19.25')
  })

  it('leaves no archive behind when the download fails', async () => {
    mocks.get.mockResolvedValue({ status: 404, statusText: 'Not Found', data: Buffer.alloc(0) })
    const { installMihomoCore } = await import('./github')

    await expect(installMihomoCore('v0.0.0')).rejects.toThrow('HTTP 404')
    expect(existsSync(join(testDir, 'data', 'cores', `temp-core.${isWin ? 'zip' : 'gz'}`))).toBe(
      false
    )
  })
})
