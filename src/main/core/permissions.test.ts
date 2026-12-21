import { EventEmitter } from 'events'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const CORE_DIR = '/opt/clash-party/resources/sidecar'
const SPECIFIC_CORE_DIR = '/data/cores'
const HELPER_PATH = '/opt/clash-party/resources/helper/clash-party-helper'

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
  stat: vi.fn(),
  lstat: vi.fn(),
  realpath: vi.fn(),
  readFile: vi.fn(),
  copyFile: vi.fn(),
  chmod: vi.fn(),
  rename: vi.fn(),
  existsSync: vi.fn(),
  checkAdminPrivileges: vi.fn(),
  getAppConfig: vi.fn(),
  appExit: vi.fn(),
  disableSysProxySync: vi.fn(),
  helperIsReady: vi.fn(),
  createWindow: vi.fn(),
  showMainWindow: vi.fn(),
  webContentsSend: vi.fn(),
  mainWindow: null as
    | (EventEmitter & {
        isDestroyed: () => boolean
        webContents: EventEmitter & { send: ReturnType<typeof vi.fn> }
      })
    | null
}))

vi.mock('child_process', () => ({ execFile: mocks.execFile, spawn: mocks.spawn, exec: vi.fn() }))
vi.mock('fs/promises', () => ({
  constants: { COPYFILE_EXCL: 1 },
  stat: mocks.stat,
  lstat: mocks.lstat,
  realpath: mocks.realpath,
  readFile: mocks.readFile,
  copyFile: mocks.copyFile,
  chmod: mocks.chmod,
  rename: mocks.rename,
  readdir: vi.fn(),
  rm: vi.fn()
}))
vi.mock('fs', () => ({ existsSync: mocks.existsSync, realpathSync: (p: string) => p }))
vi.mock('electron', () => ({
  app: { exit: mocks.appExit },
  dialog: {},
  ipcMain: { emit: vi.fn() }
}))
vi.mock('../window', () => ({
  get mainWindow() {
    return mocks.mainWindow
  },
  createWindow: mocks.createWindow,
  showMainWindow: mocks.showMainWindow
}))
vi.mock('../sys/sysproxy', () => ({ disableSysProxySync: mocks.disableSysProxySync }))
vi.mock('../config', () => ({
  getAppConfig: mocks.getAppConfig,
  getControledMihomoConfig: vi.fn(),
  patchControledMihomoConfig: vi.fn()
}))
vi.mock('../utils/dirs', () => ({
  dataDir: () => '/data',
  linuxHelperPath: () => HELPER_PATH,
  mihomoCoreDir: () => CORE_DIR,
  specificCoreDir: () => SPECIFIC_CORE_DIR,
  mihomoCorePath: (core: string) =>
    core === 'mihomo-specific' ? `${SPECIFIC_CORE_DIR}/mihomo-specific` : `${CORE_DIR}/${core}`
}))
vi.mock('../utils/logger', () => ({
  managerLogger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))
vi.mock('../sys/autoRun', () => ({ checkAutoRun: vi.fn(), enableAutoRun: vi.fn() }))
vi.mock('../../shared/i18n', () => ({ default: { t: (key: string) => key } }))
vi.mock('./admin', () => ({ checkAdminPrivileges: mocks.checkAdminPrivileges }))
vi.mock('./helperClient', () => ({
  defaultHelperClient: { isReady: mocks.helperIsReady }
}))
vi.mock('./mihomoApi', () => ({ getAxios: vi.fn() }))

const originalPlatform = process.platform

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform })
}

beforeEach(() => {
  vi.resetModules()
  mocks.execFile.mockReset()
  mocks.spawn.mockReset()
  mocks.stat.mockReset()
  mocks.lstat.mockReset()
  mocks.realpath.mockReset().mockImplementation(async (p: string) => p)
  mocks.readFile
    .mockReset()
    .mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
  mocks.copyFile.mockReset().mockResolvedValue(undefined)
  mocks.chmod.mockReset().mockResolvedValue(undefined)
  mocks.rename.mockReset().mockResolvedValue(undefined)
  mocks.existsSync.mockReset().mockReturnValue(false)
  mocks.checkAdminPrivileges.mockReset()
  mocks.getAppConfig.mockReset().mockResolvedValue({ core: 'mihomo' })
  mocks.appExit.mockReset()
  mocks.disableSysProxySync.mockReset()
  mocks.helperIsReady.mockReset().mockResolvedValue(false)
  mocks.createWindow.mockReset()
  mocks.showMainWindow.mockReset()
  mocks.webContentsSend.mockReset()
  const webContents = Object.assign(new EventEmitter(), { send: mocks.webContentsSend })
  mocks.mainWindow = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    webContents
  })
})

afterEach(() => {
  setPlatform(originalPlatform)
})

describe('grantTunPermissions', () => {
  beforeEach(() => {
    mocks.execFile.mockImplementation((_file, _args, cb) => cb(null, { stdout: '', stderr: '' }))
  })

  it('does not run chown again when the core is already setuid root', async () => {
    // The PKG installer leaves the core like this; chown inside the app bundle then fails
    // with "Operation not permitted" even as root.
    setPlatform('darwin')
    mocks.stat.mockResolvedValue({ mode: 0o104755, uid: 0 })
    const { grantTunPermissions } = await import('./permissions')

    await expect(grantTunPermissions()).resolves.toBeUndefined()
    expect(mocks.stat).toHaveBeenCalledWith(`${CORE_DIR}/mihomo`)
    expect(mocks.execFile).not.toHaveBeenCalled()
  })

  it('still asks for permission when the core is not setuid', async () => {
    setPlatform('darwin')
    mocks.stat.mockResolvedValue({ mode: 0o100755, uid: 0 })
    const { grantTunPermissions } = await import('./permissions')

    await grantTunPermissions()
    expect(mocks.execFile).toHaveBeenCalledTimes(1)
    expect(mocks.execFile.mock.calls[0][0]).toBe('osascript')
  })

  it('still asks for permission when the core cannot be read', async () => {
    setPlatform('darwin')
    mocks.stat.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
    const { grantTunPermissions } = await import('./permissions')

    await grantTunPermissions()
    expect(mocks.execFile.mock.calls[0][0]).toBe('osascript')
  })

  it('installs the systemd helper via single elevation on Linux for root-owned bundled cores and skips when already ready', async () => {
    setPlatform('linux')
    mocks.existsSync.mockImplementation(
      (p: string) => p === '/run/systemd/system' || p === '/usr/bin/pkexec'
    )
    mocks.lstat.mockImplementation(async (p: string) => ({
      isFile: () => p === HELPER_PATH || p === `${CORE_DIR}/mihomo`,
      isDirectory: () => p !== HELPER_PATH && p !== `${CORE_DIR}/mihomo`,
      isSymbolicLink: () => false,
      uid: 0,
      mode: p === HELPER_PATH || p === `${CORE_DIR}/mihomo` ? 0o100755 : 0o040755
    }))
    mocks.helperIsReady.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    mocks.execFile.mockImplementation((_file, _args, _opts, cb) => {
      const done = typeof _opts === 'function' ? _opts : cb
      done(null, { stdout: '', stderr: '' })
    })

    const { grantTunPermissions } = await import('./permissions')
    await grantTunPermissions()

    expect(mocks.execFile).toHaveBeenCalledTimes(1)
    expect(mocks.execFile.mock.calls[0][0]).toBe('/usr/bin/pkexec')
    expect(mocks.execFile.mock.calls[0][1]).toEqual([HELPER_PATH, 'install'])

    // Subsequent call when helper is already ready performs zero elevation calls
    mocks.execFile.mockClear()
    mocks.helperIsReady.mockResolvedValue(true)
    await grantTunPermissions()
    expect(mocks.execFile).not.toHaveBeenCalled()
  })

  it('authorizes mihomo-specific on root-installed packages and stages helper + cores into /var/lib/clash-party for dev and user-owned installs', async () => {
    setPlatform('linux')
    mocks.getAppConfig.mockResolvedValue({ core: 'mihomo-specific' })
    const specificPath = `${SPECIFIC_CORE_DIR}/mihomo-specific`
    const blessedHelperPath = '/var/lib/clash-party/clash-party-helper'
    const blessedSpecificPath = '/var/lib/clash-party/cores/mihomo-specific'

    // 1. System package install (helper is root-owned secure) -> zero-copy helper + CoW-staged mihomo-specific
    let blessedSpecificPayload: Buffer | null = null
    let blessedIno = 100
    mocks.existsSync.mockImplementation(
      (p: string) => p === '/run/systemd/system' || p === '/usr/bin/pkexec' || p === specificPath
    )
    mocks.lstat.mockImplementation(async (p: string) => {
      if (p === blessedSpecificPath) {
        if (!blessedSpecificPayload) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return {
          isFile: () => true,
          isDirectory: () => false,
          isSymbolicLink: () => false,
          uid: 0,
          mode: 0o100755,
          size: blessedSpecificPayload.length,
          ino: blessedIno,
          mtimeMs: 1000 + blessedIno
        }
      }
      if (p === specificPath) {
        return {
          isFile: () => true,
          isDirectory: () => false,
          isSymbolicLink: () => false,
          uid: 1000,
          mode: 0o100755,
          size: 16,
          ino: 202,
          mtimeMs: 2000
        }
      }
      return {
        isFile: () => p === HELPER_PATH,
        isDirectory: () => p !== HELPER_PATH,
        isSymbolicLink: () => false,
        uid: 0,
        mode: p === HELPER_PATH ? 0o100755 : 0o040755
      }
    })
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p === specificPath) return Buffer.from('mihomo-v1.19.26!')
      if (p === blessedSpecificPath && blessedSpecificPayload) return blessedSpecificPayload
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    })

    // First-time install with mihomo-specific selected: single Polkit prompt runs `install --core mihomo-specific=...`
    mocks.helperIsReady.mockResolvedValue(false)
    mocks.execFile.mockImplementation((_file, args: string[], _opts, cb) => {
      const done = typeof _opts === 'function' ? _opts : cb
      if (args.includes('install') && args.includes('--core')) {
        blessedSpecificPayload = Buffer.from('mihomo-v1.19.26!')
        blessedIno++
        mocks.helperIsReady.mockImplementation(
          async (expected?: string) => expected === HELPER_PATH
        )
      } else if (args.includes('authorize-core')) {
        blessedSpecificPayload = Buffer.from('mihomo-v1.19.27!')
        blessedIno++
      }
      done(null, { stdout: '', stderr: '' })
    })

    const {
      checkMihomoCorePermissions,
      getTunElevationStatus,
      grantTunPermissions,
      syncUpgradedBlessedCore,
      uninstallTunService
    } = await import('./permissions')
    await expect(checkMihomoCorePermissions()).resolves.toBe(false)
    await expect(getTunElevationStatus()).resolves.toMatchObject({
      mode: 'service',
      authorized: false,
      serviceReady: false
    })
    await grantTunPermissions()
    expect(mocks.execFile).toHaveBeenCalledTimes(1)
    expect(mocks.execFile.mock.calls[0][1]).toEqual([
      HELPER_PATH,
      'install',
      '--core',
      'mihomo-specific',
      specificPath
    ])
    await expect(checkMihomoCorePermissions()).resolves.toBe(true)
    await expect(getTunElevationStatus()).resolves.toMatchObject({
      mode: 'service',
      authorized: true,
      serviceReady: true
    })

    // Downloading a new specific version while helper is already ready runs `authorize-core`
    mocks.execFile.mockClear()
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p === specificPath) return Buffer.from('mihomo-v1.19.27!')
      if (p === blessedSpecificPath && blessedSpecificPayload) return blessedSpecificPayload
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    })
    const prevLstat = mocks.lstat.getMockImplementation()
    mocks.lstat.mockImplementation(async (p: string) => {
      if (p === specificPath) {
        return {
          isFile: () => true,
          isDirectory: () => false,
          isSymbolicLink: () => false,
          uid: 1000,
          mode: 0o100755,
          size: 16,
          ino: 203,
          mtimeMs: 3000
        }
      }
      if (!prevLstat) throw new Error('missing prevLstat')
      return prevLstat(p)
    })
    await expect(checkMihomoCorePermissions()).resolves.toBe(false)
    await expect(getTunElevationStatus()).resolves.toMatchObject({
      mode: 'service',
      authorized: false,
      serviceReady: true
    })
    await grantTunPermissions()
    expect(mocks.execFile).toHaveBeenCalledTimes(1)
    expect(mocks.execFile.mock.calls[0][1]).toEqual([
      HELPER_PATH,
      'authorize-core',
      'mihomo-specific',
      specificPath
    ])
    await expect(checkMihomoCorePermissions()).resolves.toBe(true)

    // 2. Unprivileged dev / user-directory install (helper & core owned by uid):
    // stages helper + selected core via CoW, syncs self-upgrades back, and uninstalls via root-owned staged helper!
    mocks.execFile.mockClear()
    mocks.helperIsReady.mockReset().mockResolvedValue(false)
    mocks.getAppConfig.mockResolvedValue({ core: 'mihomo' })

    const currentUid = process.getuid?.() ?? 1000
    const userStablePath = `${CORE_DIR}/mihomo`
    const blessedStablePath = '/var/lib/clash-party/cores/mihomo'
    const elfHelper = Buffer.from('\x7fELF-dev-helper-v1')
    let elfStable = Buffer.from('\x7fELF-dev-stable-v1')
    const stagedFiles = new Map<string, { payload: Buffer; ino: number }>()
    let nextIno = 500

    mocks.existsSync.mockImplementation(
      (p: string) =>
        p === '/run/systemd/system' ||
        p === '/usr/bin/pkexec' ||
        p === HELPER_PATH ||
        p === userStablePath
    )
    mocks.lstat.mockImplementation(async (p: string) => {
      const staged = stagedFiles.get(p)
      if (staged) {
        return {
          isFile: () => true,
          isDirectory: () => false,
          isSymbolicLink: () => false,
          uid: 0,
          mode: 0o100755,
          size: staged.payload.length,
          ino: staged.ino,
          mtimeMs: 5000 + staged.ino
        }
      }
      if (p === blessedHelperPath || p === blessedStablePath || p === blessedSpecificPath) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      }
      if (p.startsWith('/var') || p === '/') {
        return {
          isFile: () => false,
          isDirectory: () => true,
          isSymbolicLink: () => false,
          uid: 0,
          mode: 0o040755
        }
      }
      if (p === HELPER_PATH || p === userStablePath) {
        const buf = p === HELPER_PATH ? elfHelper : elfStable
        return {
          isFile: () => true,
          isDirectory: () => false,
          isSymbolicLink: () => false,
          uid: currentUid,
          mode: 0o100755,
          size: buf.length,
          ino: 400 + buf.length,
          mtimeMs: 4000 + buf.length
        }
      }
      return {
        isFile: () => false,
        isDirectory: () => true,
        isSymbolicLink: () => false,
        uid: currentUid,
        mode: 0o040755
      }
    })
    mocks.readFile.mockImplementation(async (p: string) => {
      const staged = stagedFiles.get(p)
      if (staged) return staged.payload
      if (p === HELPER_PATH) return elfHelper
      if (p === userStablePath) return elfStable
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    })

    // Before install: status is Not Ready without waking helper socket
    expect(await getTunElevationStatus()).toMatchObject({
      mode: 'service',
      authorized: false,
      serviceReady: false
    })
    expect(mocks.helperIsReady).not.toHaveBeenCalled()

    mocks.execFile.mockImplementation((_file, args: string[], _opts, cb) => {
      const done = typeof _opts === 'function' ? _opts : cb
      if (args[0] === HELPER_PATH && args[1] === 'install') {
        stagedFiles.set(blessedHelperPath, { payload: elfHelper, ino: ++nextIno })
        stagedFiles.set(blessedStablePath, { payload: elfStable, ino: ++nextIno })
        mocks.helperIsReady.mockImplementation(
          async (expected?: string) => expected === blessedHelperPath
        )
      } else if (args[0] === blessedHelperPath && args[1] === 'authorize-core') {
        stagedFiles.set(blessedStablePath, { payload: elfStable, ino: ++nextIno })
      } else if (args[0] === blessedHelperPath && args[1] === 'uninstall') {
        stagedFiles.clear()
        mocks.helperIsReady.mockResolvedValue(false)
      }
      done(null, { stdout: '', stderr: '' })
    })

    await grantTunPermissions()
    expect(mocks.execFile).toHaveBeenCalledTimes(1)
    expect(mocks.execFile.mock.calls[0][1]).toEqual([
      HELPER_PATH,
      'install',
      '--core',
      'mihomo',
      userStablePath
    ])
    await expect(getTunElevationStatus()).resolves.toMatchObject({
      mode: 'service',
      authorized: true,
      serviceReady: true
    })

    // Updating mihomo binary in dev tree triggers `authorize-core` via root-owned staged helper
    mocks.execFile.mockClear()
    elfStable = Buffer.from('\x7fELF-dev-stable-v2-updated')
    await expect(getTunElevationStatus()).resolves.toMatchObject({
      mode: 'service',
      authorized: false,
      serviceReady: true
    })
    await grantTunPermissions()
    expect(mocks.execFile.mock.calls[0][1]).toEqual([
      blessedHelperPath,
      'authorize-core',
      'mihomo',
      userStablePath
    ])
    await expect(checkMihomoCorePermissions()).resolves.toBe(true)

    // Concurrent POST /upgrade + coreWatcher triggers serialize and copy only once with COPYFILE_EXCL
    const selfUpgraded = Buffer.from('\x7fELF-dev-stable-v3-self-upgraded')
    stagedFiles.set(blessedStablePath, { payload: selfUpgraded, ino: ++nextIno })
    mocks.rename.mockImplementationOnce(async () => {
      elfStable = selfUpgraded
    })
    await Promise.all([syncUpgradedBlessedCore(), syncUpgradedBlessedCore()])
    expect(mocks.copyFile).toHaveBeenCalledTimes(1)
    expect(mocks.copyFile).toHaveBeenCalledWith(
      blessedStablePath,
      `${userStablePath}.upgrade-${process.pid}-1`,
      1
    )
    await expect(checkMihomoCorePermissions()).resolves.toBe(true)

    // Uninstall executes the root-owned staged helper, never the user-writable path
    mocks.execFile.mockClear()
    await uninstallTunService()
    expect(mocks.execFile.mock.calls[0][1]).toEqual([blessedHelperPath, 'uninstall'])
  })
})

describe('checkMihomoCorePermissions', () => {
  it('reports setuid root cores as authorized and others as not', async () => {
    setPlatform('darwin')
    const { checkMihomoCorePermissions } = await import('./permissions')

    mocks.stat.mockResolvedValueOnce({ mode: 0o104755, uid: 0 })
    expect(await checkMihomoCorePermissions()).toBe(true)
    mocks.stat.mockResolvedValueOnce({ mode: 0o100755, uid: 0 })
    expect(await checkMihomoCorePermissions()).toBe(false)
    mocks.stat.mockRejectedValueOnce(new Error('ENOENT'))
    expect(await checkMihomoCorePermissions()).toBe(false)
  })
})

describe('restartAsAdmin', () => {
  const originalArgv = process.argv

  type ExecCallback = (error: Error | null, result?: { stdout: string; stderr: string }) => void

  // `granted` decides how the user answers the UAC prompt.
  function mockElevation(granted: boolean): void {
    mocks.execFile.mockImplementation(
      (_file: string, _args: string[], _options: unknown, cb: ExecCallback) => {
        if (granted) cb(null, { stdout: '', stderr: '' })
        else cb(Object.assign(new Error('Command failed'), { code: 1 }))
      }
    )
  }

  function elevateScript(): string {
    const [file, args, options] = mocks.execFile.mock.calls[0]
    expect(file).toBe('powershell.exe')
    expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command'])
    expect(options).toMatchObject({ windowsHide: true })
    return args[3]
  }

  async function restart(
    forTun = true
  ): Promise<{ stopCore: ReturnType<typeof vi.fn>; result: Promise<void> }> {
    const stopCore = vi.fn().mockResolvedValue(undefined)
    const permissions = await import('./permissions')
    permissions.setStopCoreBeforeAdminRestart(stopCore)
    return { stopCore, result: permissions.restartAsAdmin(forTun) }
  }

  beforeEach(() => {
    setPlatform('win32')
    process.argv = [
      'C:\\Clash Party\\Clash Party.exe',
      "--it's",
      '--admin-restart-for-tun',
      '--admin-restart-wait-pid=1'
    ]
  })

  afterEach(() => {
    process.argv = originalArgv
  })

  it('asks for admin rights while the app is still running, then stops the core and quits', async () => {
    mockElevation(true)
    const { stopCore, result } = await restart()
    await result

    expect(stopCore).toHaveBeenCalledWith(true)
    expect(mocks.disableSysProxySync).toHaveBeenCalledTimes(1)
    expect(mocks.appExit).toHaveBeenCalledWith(0)
    const order = [
      mocks.execFile.mock.invocationCallOrder[0],
      stopCore.mock.invocationCallOrder[0],
      mocks.disableSysProxySync.mock.invocationCallOrder[0],
      mocks.appExit.mock.invocationCallOrder[0]
    ]
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  it('elevates the app itself and tells the new instance which process to wait for', async () => {
    mockElevation(true)
    const { result } = await restart()
    await result

    // The UAC prompt must name the app, not a helper such as PowerShell.
    expect(elevateScript()).toBe(
      `try { Start-Process -FilePath '${process.execPath}' -ArgumentList '--it''s', '--admin-restart-for-tun', '--admin-restart-wait-pid=${process.pid}' -Verb RunAs -ErrorAction Stop } catch { exit 1 }`
    )
  })

  it('does not add the TUN flag for a plain admin restart', async () => {
    mockElevation(true)
    const { result } = await restart(false)
    await result

    expect(elevateScript()).toContain(
      `-ArgumentList '--it''s', '--admin-restart-wait-pid=${process.pid}' -Verb RunAs`
    )
  })

  it('keeps the app and the core running when UAC is declined', async () => {
    mockElevation(false)
    const { stopCore, result } = await restart()

    await expect(result).rejects.toThrow('Administrator permission was not granted')
    expect(stopCore).not.toHaveBeenCalled()
    expect(mocks.disableSysProxySync).not.toHaveBeenCalled()
    expect(mocks.appExit).not.toHaveBeenCalled()
  })
})

describe('waitForAdminRestartSource', () => {
  const originalArgv = process.argv
  let killSpy: ReturnType<typeof vi.spyOn>

  function gone(): never {
    throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
  }

  beforeEach(() => {
    setPlatform('win32')
    killSpy = vi.spyOn(process, 'kill')
  })

  afterEach(() => {
    killSpy.mockRestore()
    process.argv = originalArgv
  })

  it('blocks until the instance that asked for the restart has exited', async () => {
    process.argv = ['Clash Party.exe', '--admin-restart-for-tun', '--admin-restart-wait-pid=4321']
    // Still running for two checks (one of them without access), then gone.
    killSpy
      .mockImplementationOnce(() => true)
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
      })
      .mockImplementation(gone)
    const { waitForAdminRestartSource } = await import('./permissions')

    waitForAdminRestartSource()
    expect(killSpy.mock.calls).toEqual([
      [4321, 0],
      [4321, 0],
      [4321, 0]
    ])
  })

  it('gives up after the timeout when the old instance never exits', async () => {
    process.argv = ['Clash Party.exe', '--admin-restart-wait-pid=4321']
    killSpy.mockImplementation(() => true)
    const now = vi.spyOn(Date, 'now')
    let clock = 0
    // Each look at the clock moves it forward 4 seconds: the 10 second limit is hit quickly.
    now.mockImplementation(() => (clock += 4000))
    const { waitForAdminRestartSource } = await import('./permissions')

    waitForAdminRestartSource()
    expect(killSpy.mock.calls.length).toBeGreaterThan(0)
    expect(killSpy.mock.calls.length).toBeLessThan(4)
    now.mockRestore()
  })

  it.each([
    ['no wait argument', ['Clash Party.exe', '--admin-restart-for-tun']],
    ['an invalid process id', ['Clash Party.exe', '--admin-restart-wait-pid=abc']],
    ['a zero process id', ['Clash Party.exe', '--admin-restart-wait-pid=0']]
  ])('does not wait with %s', async (_name, argv) => {
    process.argv = argv
    const { waitForAdminRestartSource } = await import('./permissions')

    waitForAdminRestartSource()
    expect(killSpy).not.toHaveBeenCalled()
  })

  it('does nothing on other platforms', async () => {
    setPlatform('darwin')
    process.argv = ['Clash Party', '--admin-restart-wait-pid=4321']
    const { waitForAdminRestartSource } = await import('./permissions')

    waitForAdminRestartSource()
    expect(killSpy).not.toHaveBeenCalled()
  })
})

describe('checkHighPrivilegeCore on Windows', () => {
  type ExecCallback = (error: Error | null, result?: { stdout: string; stderr: string }) => void

  function row(image: string, pid: number, session: number): string {
    return `"${image}","${pid}","${session === 0 ? 'Services' : 'Console'}","${session}","12,345 K"`
  }

  function mockCommands(tasklist: string[], getProcess: object[]): void {
    mocks.execFile.mockImplementation(
      (file: string, _args: string[], _options: unknown, cb: ExecCallback) => {
        const stdout = file === 'tasklist' ? tasklist.join('\r\n') : JSON.stringify(getProcess)
        cb(null, { stdout, stderr: '' })
      }
    )
  }

  function powershellCalls(): unknown[][] {
    return mocks.execFile.mock.calls.filter((call) => call[0] === 'powershell')
  }

  let killSpy: ReturnType<typeof vi.spyOn> | undefined

  beforeEach(() => {
    setPlatform('win32')
    mocks.existsSync.mockReturnValue(true)
    mocks.checkAdminPrivileges.mockResolvedValue(false)
  })

  afterEach(() => {
    killSpy?.mockRestore()
    killSpy = undefined
  })

  function mockKill(killError?: string): void {
    killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      if (killError) throw Object.assign(new Error(killError), { code: killError })
      return true
    })
  }

  it("ignores another signed-in user's core", async () => {
    // A standard user cannot read the Path of an administrator's processes, which made
    // the administrator's normal core look like an elevated one in this session.
    mockCommands(
      [
        row('Clash Party.exe', process.pid, 2),
        row('mihomo.exe', 4321, 1),
        // A disconnected session has an empty session name.
        '"mihomo.exe","5678","","3","12,345 K"'
      ],
      [{ Name: 'mihomo', Id: 4321, Path: null }]
    )
    const { checkHighPrivilegeCore } = await import('./permissions')

    expect(await checkHighPrivilegeCore()).toBe(false)
    expect(powershellCalls()).toHaveLength(0)
  })

  it('still detects an elevated core in the current session', async () => {
    mockCommands(
      [
        row('Clash Party.exe', process.pid, 1),
        row('mihomo.exe', 4321, 1),
        row('mihomo.exe', 99, 2)
      ],
      [{ Name: 'mihomo', Id: 4321, Path: null }]
    )
    const { checkHighPrivilegeCore } = await import('./permissions')

    expect(await checkHighPrivilegeCore()).toBe(true)
    expect(powershellCalls()[0][1]).toContain(
      'Get-Process -Id 4321 -ErrorAction SilentlyContinue | Select-Object Name,Id,Path | ConvertTo-Json -Compress'
    )
  })

  it('still detects a core running in the services session', async () => {
    mockCommands(
      [row('Clash Party.exe', process.pid, 1), row('mihomo.exe', 4321, 0)],
      [{ Name: 'mihomo', Id: 4321, Path: null }]
    )
    const { checkHighPrivilegeCore } = await import('./permissions')

    expect(await checkHighPrivilegeCore()).toBe(true)
  })

  it('falls back to every core when its own session cannot be found', async () => {
    mockCommands([row('mihomo.exe', 4321, 1)], [{ Name: 'mihomo', Id: 4321, Path: null }])
    const { checkHighPrivilegeCore } = await import('./permissions')

    expect(await checkHighPrivilegeCore()).toBe(true)
  })

  it('gives the full process scan enough time on a slow machine (#2322)', async () => {
    mockCommands([row('Clash Party.exe', process.pid, 1)], [])
    const { checkHighPrivilegeCore } = await import('./permissions')

    await checkHighPrivilegeCore()
    const scan = mocks.execFile.mock.calls.find(
      (call) => call[0] === 'tasklist' && !(call[1] as string[]).includes('/FI')
    )
    expect((scan?.[2] as { timeout: number }).timeout).toBe(10000)
  })

  describe("lightweight mode's core.pid (#2322)", () => {
    function mockPidFileCore(pid: number, killError?: string): void {
      mocks.readFile.mockResolvedValue(`${pid}\n`)
      mockKill(killError)
    }

    it('detects the elevated core even when the full process scan times out', async () => {
      // A standard user gets EPERM when probing an elevated process; it is alive, not gone.
      mockPidFileCore(13848, 'EPERM')
      mocks.execFile.mockImplementation(
        (_file: string, args: string[], _options: unknown, cb: ExecCallback) => {
          if (args.includes('/FI')) {
            cb(null, { stdout: '"mihomo-smart.exe","13848","Console","1","50,000 K"', stderr: '' })
          } else {
            cb(new Error('Command failed: tasklist /FO CSV /NH'))
          }
        }
      )
      const { checkHighPrivilegeCore } = await import('./permissions')

      expect(await checkHighPrivilegeCore()).toBe(true)
      expect(mocks.readFile).toHaveBeenCalledWith(expect.stringContaining('core.pid'), 'utf-8')
      expect(killSpy).toHaveBeenCalledWith(13848, 0)
      // the PID lookup must not give up sooner than the full list took on the reporter's machine
      const lookup = mocks.execFile.mock.calls.find((call) => (call[1] as string[]).includes('/FI'))
      expect((lookup?.[2] as { timeout: number }).timeout).toBe(10000)
    })

    it('does not treat a PID reused by another program as the core', async () => {
      mockPidFileCore(13848, 'EPERM')
      mocks.execFile.mockImplementation(
        (_file: string, args: string[], _options: unknown, cb: ExecCallback) => {
          if (args.includes('/FI')) {
            cb(null, { stdout: '"svchost.exe","13848","Services","0","9,000 K"', stderr: '' })
          } else {
            cb(null, { stdout: row('Clash Party.exe', process.pid, 1), stderr: '' })
          }
        }
      )
      const { checkHighPrivilegeCore } = await import('./permissions')

      expect(await checkHighPrivilegeCore()).toBe(false)
    })

    it('ignores a core it can still signal (same privileges) or one that has exited', async () => {
      for (const killError of [undefined, 'ESRCH']) {
        mockPidFileCore(13848, killError)
        mockCommands([row('Clash Party.exe', process.pid, 1)], [])
        const { checkHighPrivilegeCore } = await import('./permissions')

        expect(await checkHighPrivilegeCore()).toBe(false)
        expect(
          mocks.execFile.mock.calls.some((call) => (call[1] as string[]).includes('/FI'))
        ).toBe(false)
        killSpy?.mockRestore()
        mocks.execFile.mockClear()
      }
    })
  })

  describe('missing core path and PowerShell fallback', () => {
    function mockPowerShellFailure(tasklist: string[]): void {
      mocks.execFile.mockImplementation(
        (file: string, _args: string[], _options: unknown, cb: ExecCallback) => {
          if (file === 'tasklist') cb(null, { stdout: tasklist.join('\r\n'), stderr: '' })
          else cb(new Error('PowerShell failed'))
        }
      )
    }

    it('still detects an elevated core in core.pid when the core file is missing', async () => {
      mocks.existsSync.mockReturnValue(false)
      mocks.readFile.mockResolvedValue('13848\n')
      mockKill('EPERM')
      mocks.execFile.mockImplementation(
        (_file: string, args: string[], _options: unknown, cb: ExecCallback) => {
          if (args.includes('/FI')) {
            cb(null, {
              stdout: '"mihomo-smart.exe","13848","Console","1","50,000 K"',
              stderr: ''
            })
          } else {
            cb(new Error('Command failed: tasklist /FO CSV /NH'))
          }
        }
      )
      const { checkHighPrivilegeCore } = await import('./permissions')

      expect(await checkHighPrivilegeCore()).toBe(true)
      expect(killSpy).toHaveBeenCalledWith(13848, 0)
      expect(mocks.checkAdminPrivileges).not.toHaveBeenCalled()
    })

    it('still detects a running same-session elevated mihomo process when the core file is missing', async () => {
      mocks.existsSync.mockReturnValue(false)
      mockCommands(
        [row('Clash Party.exe', process.pid, 1), row('mihomo.exe', 4321, 1)],
        [{ Name: 'mihomo', Id: 4321, Path: null }]
      )
      const { checkHighPrivilegeCore } = await import('./permissions')

      expect(await checkHighPrivilegeCore()).toBe(true)
      expect(mocks.checkAdminPrivileges).not.toHaveBeenCalled()
    })

    it('returns false without checking admin privileges when the core file is missing and no elevated core is running', async () => {
      mocks.existsSync.mockReturnValue(false)
      mockCommands([row('Clash Party.exe', process.pid, 1)], [])
      const { checkHighPrivilegeCore } = await import('./permissions')

      expect(await checkHighPrivilegeCore()).toBe(false)
      expect(mocks.checkAdminPrivileges).not.toHaveBeenCalled()
    })

    it('treats an inaccessible candidate process as elevated when PowerShell inspection fails', async () => {
      mockKill('EPERM')
      mockPowerShellFailure([row('Clash Party.exe', process.pid, 1), row('mihomo.exe', 4321, 1)])
      const { checkHighPrivilegeCore } = await import('./permissions')

      expect(await checkHighPrivilegeCore()).toBe(true)
      expect(killSpy).toHaveBeenCalledWith(4321, 0)
    })

    it.each([undefined, 'ESRCH'])(
      'does not report an elevated core when PowerShell inspection fails and process.kill returns %s',
      async (killError) => {
        mockKill(killError)
        mockPowerShellFailure([row('Clash Party.exe', process.pid, 1), row('mihomo.exe', 4321, 1)])
        const { checkHighPrivilegeCore } = await import('./permissions')

        expect(await checkHighPrivilegeCore()).toBe(false)
        expect(killSpy).toHaveBeenCalledWith(4321, 0)
      }
    )
  })
})

describe('LinuxElevation helpers and fallback chain', () => {
  it('aborts on pkexec exit 126 (user cancel) and falls back to sudo -S password prompt on exit 127', async () => {
    mocks.existsSync.mockImplementation(
      (p: string) => p === '/usr/bin/pkexec' || p === '/usr/bin/sudo'
    )
    const { ElevationCancelledError, runElevatedLinuxCommand, setSudoPasswordPromptHandler } =
      await import('./linuxElevation')

    // 1. pkexec exit 126 -> ElevationCancelledError without calling sudo
    mocks.execFile.mockImplementation((_file, _args, _opts, cb) => {
      cb(Object.assign(new Error('dismissed'), { code: 126 }))
    })
    await expect(runElevatedLinuxCommand('/bin/true', [])).rejects.toBeInstanceOf(
      ElevationCancelledError
    )
    expect(mocks.execFile).toHaveBeenCalledTimes(1)

    // 2. pkexec exit 127 (no polkit agent) -> sudo -n fails -> sudo -n true fails -> prompts & runs sudo -S
    mocks.execFile.mockImplementation((file: string, args: string[], _opts, cb) => {
      if (file.endsWith('pkexec')) {
        cb(Object.assign(new Error('no agent'), { code: 127 }))
        return
      }
      if (file.endsWith('sudo') && args[0] === '-n') {
        cb(Object.assign(new Error('a password is required'), { code: 1 }))
        return
      }
      cb(new Error(`unexpected: ${file}`))
    })

    let writtenStdin = ''
    mocks.spawn.mockImplementation(() => {
      const proc = new EventEmitter() as EventEmitter & {
        stdin: EventEmitter & { write: (s: string) => void; end: () => void }
        stderr: EventEmitter
        kill: () => void
      }
      proc.stdin = Object.assign(new EventEmitter(), {
        write: (s: string) => {
          writtenStdin += s
        },
        end: () => {
          setImmediate(() => proc.emit('close', 0))
        }
      })
      proc.stderr = new EventEmitter()
      proc.kill = vi.fn()
      return proc
    })

    setSudoPasswordPromptHandler(async ({ command }) => {
      expect(command).toBe(`${HELPER_PATH} install`)
      return 's3cr3t'
    })

    try {
      await runElevatedLinuxCommand(HELPER_PATH, ['install'])
      expect(mocks.spawn).toHaveBeenCalledWith(
        '/usr/bin/sudo',
        ['-S', '-p', '', '--', HELPER_PATH, 'install'],
        expect.any(Object)
      )
      expect(writtenStdin).toBe('s3cr3t\n')
    } finally {
      setSudoPasswordPromptHandler(null)
    }
  })

  it('refuses uninstallTunService when no root-owned helper exists and reports unsupported on non-systemd Linux', async () => {
    setPlatform('linux')
    const { getTunElevationStatus, grantTunPermissions, uninstallTunService } =
      await import('./permissions')

    // Non-root helper binary without a root-blessed staged helper must never be executed as root on uninstall
    mocks.lstat.mockResolvedValue({
      isFile: () => true,
      isDirectory: () => false,
      isSymbolicLink: () => false,
      uid: 1000,
      mode: 0o100755
    })
    await expect(uninstallTunService()).rejects.toThrow('untrusted helper binary')
    expect(mocks.execFile).not.toHaveBeenCalled()

    // Non-systemd Linux reports mode: 'unsupported' without waking helper
    mocks.existsSync.mockReturnValue(false)
    const status = await getTunElevationStatus()
    expect(status).toMatchObject({
      mode: 'unsupported',
      authorized: false,
      serviceReady: false
    })
    expect(mocks.helperIsReady).not.toHaveBeenCalled()
    await expect(grantTunPermissions()).rejects.toThrow('tun.error.linuxSystemdRequired')
  })

  it('recreates mainWindow in tray-only mode for default sudo prompt and cancels immediately on window close', async () => {
    mocks.existsSync.mockImplementation((p: string) => p === '/usr/bin/sudo')
    mocks.execFile.mockImplementation((file: string, _args, _opts, cb) => {
      if (file === 'pkexec') {
        cb(Object.assign(new Error('not found'), { code: 'ENOENT' }))
        return
      }
      cb(Object.assign(new Error('password required'), { code: 1 }))
    })

    // Simulate tray-only mode where mainWindow was destroyed
    mocks.mainWindow = null
    let freshWin!: EventEmitter & {
      isDestroyed: () => boolean
      webContents: EventEmitter & { send: ReturnType<typeof vi.fn> }
    }
    mocks.createWindow.mockImplementation(async () => {
      const webContents = Object.assign(new EventEmitter(), {
        send: vi.fn(() => {
          // User closes the window while prompt is displayed -> must settle immediately without 65s hang
          setImmediate(() => freshWin.emit('closed'))
        })
      })
      freshWin = Object.assign(new EventEmitter(), {
        isDestroyed: () => false,
        webContents
      })
      mocks.mainWindow = freshWin
    })

    const { ElevationCancelledError, runElevatedLinuxCommand } = await import('./linuxElevation')
    await expect(runElevatedLinuxCommand(HELPER_PATH, ['install'])).rejects.toBeInstanceOf(
      ElevationCancelledError
    )
    expect(mocks.createWindow).toHaveBeenCalledTimes(1)
    expect(mocks.showMainWindow).toHaveBeenCalledTimes(1)
  })
})
