import { EventEmitter } from 'events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseTailscaleLog } from './tailscale-auth'

const h = vi.hoisted(() => ({
  events: [] as string[],
  online: true,
  uploadRuntimeConfigIfChanged: vi.fn(),
  patchMihomoConfig: vi.fn(),
  mihomoHotReloadConfig: vi.fn(),
  getAppConfig: vi.fn(),
  getControledMihomoConfig: vi.fn(),
  patchControledMihomoConfig: vi.fn(),
  getProfileItem: vi.fn(),
  manageSmartOverride: vi.fn(),
  generateProfile: vi.fn(),
  spawn: vi.fn(),
  ensureRuntimeFiles: vi.fn(),
  cleanupSocketFile: vi.fn(),
  cleanupWindowsNamedPipes: vi.fn(),
  waitForCoreReady: vi.fn(),
  getAxios: vi.fn(),
  syncControlDnsAfterApply: vi.fn(),
  setPublicDNS: vi.fn(),
  recoverDNS: vi.fn(),
  showMessageBox: vi.fn(),
  showNotification: vi.fn(),
  dismissNotification: vi.fn(),
  waitForMihomoLogsConnected: vi.fn(),
  emit: vi.fn(),
  warn: vi.fn(),
  existsSync: vi.fn<(p: string) => boolean>(),
  resolveLinuxTunMode: vi.fn<() => 'service' | 'unsupported'>(),
  uninstallLinuxTunService: vi.fn(),
  validateTunPermissionsOnStartup: vi.fn(),
  updateTrayIcon: vi.fn(),
  showErrorBoxAsync: vi.fn(),
  helperClient: {
    socketPath: '/run/clash-party/helper.sock',
    ping: vi.fn(),
    isReady: vi.fn(),
    status: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    detach: vi.fn(),
    attach: vi.fn(),
    streamEvents: vi.fn()
  },
  ipcMainOn: vi.fn(),
  ipcMainRemoveAllListeners: vi.fn(),
  watch: vi.fn(),

  readFile: vi.fn(),
  mkdir: vi.fn(),
  rm: vi.fn(),
  writeFile: vi.fn(),
  chokidarWatch: vi.fn(),
  startMihomoTraffic: vi.fn(),
  startMihomoConnections: vi.fn(),
  startMihomoLogs: vi.fn(),
  startMihomoMemory: vi.fn(),
  stopMihomoConnections: vi.fn(),
  stopMihomoTraffic: vi.fn(),
  stopMihomoLogs: vi.fn(),
  stopMihomoMemory: vi.fn()
}))

vi.mock('chokidar', () => ({ default: { watch: h.chokidarWatch } }))
vi.mock('fs', () => ({ existsSync: h.existsSync, watch: h.watch }))
vi.mock('fs/promises', () => ({
  readFile: h.readFile,
  mkdir: h.mkdir,
  rm: h.rm,
  writeFile: h.writeFile
}))
vi.mock('electron', () => ({
  app: {},
  dialog: { showMessageBox: h.showMessageBox },
  ipcMain: {
    emit: h.emit,
    on: h.ipcMainOn,
    removeAllListeners: h.ipcMainRemoveAllListeners
  },
  net: { isOnline: () => h.online }
}))
vi.mock('../window', () => ({
  mainWindow: { webContents: { send: (channel: string) => h.events.push(channel) } }
}))
vi.mock('../config', () => ({
  getAppConfig: h.getAppConfig,
  getControledMihomoConfig: h.getControledMihomoConfig,
  getProfileItem: h.getProfileItem,
  patchControledMihomoConfig: h.patchControledMihomoConfig,
  manageSmartOverride: h.manageSmartOverride
}))
vi.mock('../utils/dirs', () => ({
  dataDir: () => '/test/data',
  coreLogPath: () => '/test/log/core.log',
  linuxHelperPath: () => '/test/helper/clash-party-helper',
  mihomoCoreDir: () => '/test/core',
  mihomoCorePath: (core = 'mihomo') =>
    core === 'mihomo-specific' ? '/test/specific/mihomo-specific' : `/test/core/${core}`,
  mihomoProfileWorkDir: (id: string) => `/test/work/${id}`,
  mihomoTestDir: () => '/test/check',
  mihomoWorkConfigPath: (id: string) => `/test/work/${id}/config.yaml`,
  mihomoWorkDir: () => '/test/work',
  specificCoreDir: () => '/test/specific'
}))
vi.mock('../resolve/gistApi', () => ({
  uploadRuntimeConfigIfChanged: h.uploadRuntimeConfigIfChanged
}))
vi.mock('../resolve/trafficMonitor', () => ({}))
vi.mock('../resolve/tray', () => ({ updateTrayIcon: h.updateTrayIcon }))
vi.mock('../sys/sysproxy', () => ({}))
vi.mock('../utils/init', () => ({
  ensureRuntimeFiles: h.ensureRuntimeFiles,
  showErrorBoxAsync: h.showErrorBoxAsync
}))
vi.mock('../utils/age', () => ({ parseAgeSecretKeys: () => [] }))
vi.mock('../../shared/i18n', () => ({ default: { t: (key: string) => key } }))
vi.mock('../utils/logger', () => ({
  managerLogger: { info: vi.fn(), warn: h.warn, error: vi.fn() }
}))
vi.mock('../utils/logFile', () => ({
  createCoreLogWritableStream: () => ({ write: vi.fn(), end: vi.fn() })
}))
vi.mock('../utils/notification', () => ({
  dismissNotification: h.dismissNotification,
  showNotification: h.showNotification
}))
vi.mock('./mihomoApi', () => ({
  patchMihomoConfig: h.patchMihomoConfig,
  mihomoHotReloadConfig: h.mihomoHotReloadConfig,
  getAxios: h.getAxios,
  waitForMihomoLogsConnected: h.waitForMihomoLogsConnected,
  startMihomoTraffic: h.startMihomoTraffic,
  startMihomoConnections: h.startMihomoConnections,
  startMihomoLogs: h.startMihomoLogs,
  startMihomoMemory: h.startMihomoMemory,
  stopMihomoConnections: h.stopMihomoConnections,
  stopMihomoTraffic: h.stopMihomoTraffic,
  stopMihomoLogs: h.stopMihomoLogs,
  stopMihomoMemory: h.stopMihomoMemory
}))
vi.mock('./factory', () => ({ generateProfile: h.generateProfile }))
vi.mock('./dnsOverrideGuard', () => ({ syncControlDnsAfterApply: h.syncControlDnsAfterApply }))
vi.mock('./smartModel', () => ({ syncSmartModelToTestDir: vi.fn() }))
vi.mock('./helperClient', () => ({
  LINUX_HELPER_SOCKET_PATH: '/run/clash-party/helper.sock',
  defaultHelperClient: h.helperClient
}))
vi.mock('./linuxElevation', () => ({
  BLESSED_CORES_DIR: '/var/lib/clash-party/cores',
  isElevationCancelledError: vi.fn(() => false),
  submitSudoPassword: vi.fn()
}))
vi.mock('./permissions', () => ({
  setStopCoreBeforeAdminRestart: vi.fn(),
  checkAdminRestartForTun: vi.fn(),
  getSessionAdminStatus: () => false,
  isValidCoreName: (core: string) =>
    ['mihomo', 'mihomo-alpha', 'mihomo-smart', 'mihomo-specific'].includes(core),
  isLinuxServiceCoreAuthorized: () => h.helperClient.isReady('/test/helper/clash-party-helper'),
  resolveLinuxTunMode: h.resolveLinuxTunMode,
  syncUpgradedBlessedCore: vi.fn().mockResolvedValue(undefined),
  uninstallTunService: h.uninstallLinuxTunService,
  validateTunPermissionsOnStartup: h.validateTunPermissionsOnStartup
}))
vi.mock('./process', () => ({
  cleanupSocketFile: h.cleanupSocketFile,
  cleanupWindowsNamedPipes: h.cleanupWindowsNamedPipes,
  waitForCoreReady: h.waitForCoreReady,
  verifyProcessOwner: vi.fn()
}))
vi.mock('./dns', () => ({ setPublicDNS: h.setPublicDNS, recoverDNS: h.recoverDNS }))
vi.mock('./providerWatcher', () => ({
  startProxyProviderWatcher: vi.fn(),
  stopProxyProviderWatcher: vi.fn()
}))
vi.mock('./tailscale-auth', async () => {
  const actual = await vi.importActual<typeof import('./tailscale-auth')>('./tailscale-auth')
  return { parseTailscaleLog: vi.fn(actual.parseTailscaleLog) }
})
vi.mock('child_process', () => ({ spawn: h.spawn, execFile: vi.fn() }))
// Fake core PIDs must never reach the Windows process priority API.
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>()
  return { ...actual, default: { ...actual, setPriority: vi.fn() } }
})

interface FakeProc extends EventEmitter {
  pid: number
  killed: boolean
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  stdout: EventEmitter & { pipe: () => void }
  stderr: EventEmitter & { pipe: () => void }
  stdin: EventEmitter & { unref: () => void; destroy: () => void }
  kill: (signal?: NodeJS.Signals) => boolean
  unref: () => void
}

type FsWatchCallback = (eventType: string, filename: string | Buffer | null) => void
type FakeFsWatcher = EventEmitter & { close: ReturnType<typeof vi.fn> }

let nextPid = 900000
let coreProcs: FakeProc[] = []
let fsWatchers: FakeFsWatcher[] = []
let fsWatchCallbacks: FsWatchCallback[] = []

function createFakeProcess(): FakeProc {
  const proc = new EventEmitter() as FakeProc
  proc.pid = nextPid++
  proc.killed = false
  proc.exitCode = null
  proc.signalCode = null
  proc.stdout = Object.assign(new EventEmitter(), { pipe: () => {} })
  proc.stderr = Object.assign(new EventEmitter(), { pipe: () => {} })
  proc.stdin = Object.assign(new EventEmitter(), { unref: () => {}, destroy: () => {} })
  proc.kill = (signal) => {
    proc.signalCode = signal ?? 'SIGTERM'
    proc.killed = true
    return true
  }
  proc.unref = () => {}
  return proc
}

function emitApiReady(proc: FakeProc): void {
  const transport = process.platform === 'win32' ? 'pipe' : 'unix'
  proc.stdout.emit('data', Buffer.from(`RESTful API ${transport} listening at /test/mihomo.sock\n`))
}

function emitProviderReady(proc: FakeProc): void {
  proc.stdout.emit('data', Buffer.from('Start initial compatible provider default\n'))
}

async function settleMicrotasks(): Promise<void> {
  for (let i = 0; i < 100; i++) await Promise.resolve()
}

async function startPostUpCore(): Promise<{ starting: Promise<Promise<void>[]> }> {
  h.getAppConfig.mockResolvedValue({
    core: 'mihomo',
    autoSetDNS: true,
    diffWorkDir: false,
    mihomoCpuPriority: 'PRIORITY_NORMAL',
    coreStartupMode: 'post-up',
    testProfileOnStart: false
  })
  const { startCore } = await import('./manager')
  const starting = startCore()
  await vi.waitFor(() => expect(coreProcs).toHaveLength(1))
  expect(h.watch).toHaveBeenCalledTimes(1)
  return { starting }
}

function triggerPostUpHook(): void {
  const spawnArgs = h.spawn.mock.calls
    .map((call) => call[1])
    .find((args): args is string[] => Array.isArray(args) && args.includes('-post-up'))
  const postUpIndex = spawnArgs?.indexOf('-post-up') ?? -1
  const command = postUpIndex >= 0 ? String(spawnArgs?.[postUpIndex + 1] ?? '') : ''
  expect(command).toContain('core-hooks')
  const hookFile = command.match(/core-hooks[\\/]([^\\/'"\s]+\.up)/)?.[1] ?? ''
  expect(hookFile).not.toBe('')
  const callback = fsWatchCallbacks.at(-1)
  expect(callback).toBeDefined()
  callback?.('rename', hookFile)
}

beforeEach(() => {
  vi.useRealTimers()
  vi.resetModules()
  coreProcs = []
  fsWatchers = []
  fsWatchCallbacks = []
  h.events.length = 0
  h.online = true
  h.warn.mockReset()
  h.emit.mockReset()
  h.ipcMainOn.mockReset()
  h.ipcMainRemoveAllListeners.mockReset()
  h.showMessageBox.mockReset().mockResolvedValue({ response: 0 })
  h.showNotification.mockReset()
  h.dismissNotification.mockReset()
  h.waitForMihomoLogsConnected.mockReset().mockResolvedValue(true)
  h.existsSync.mockReset().mockReturnValue(false)
  h.resolveLinuxTunMode.mockReset().mockReturnValue('unsupported')
  h.uninstallLinuxTunService.mockReset().mockResolvedValue(undefined)
  h.validateTunPermissionsOnStartup.mockReset().mockResolvedValue(undefined)
  h.updateTrayIcon.mockReset().mockResolvedValue(undefined)
  h.showErrorBoxAsync.mockReset()
  h.helperClient.ping.mockReset()
  h.helperClient.isReady.mockReset().mockResolvedValue(false)
  h.helperClient.status.mockReset().mockResolvedValue({ state: 'idle' })
  h.helperClient.start.mockReset()
  h.helperClient.stop.mockReset().mockResolvedValue({ stopped: true })
  h.helperClient.detach.mockReset().mockResolvedValue(undefined)
  h.helperClient.attach.mockReset()
  h.helperClient.streamEvents.mockReset().mockReturnValue(() => {})
  vi.mocked(parseTailscaleLog).mockClear()
  h.existsSync.mockReset().mockReturnValue(false)
  h.readFile.mockReset().mockResolvedValue('')
  h.mkdir.mockReset().mockResolvedValue(undefined)
  h.rm.mockReset().mockResolvedValue(undefined)
  h.writeFile.mockReset().mockResolvedValue(undefined)
  h.watch.mockReset().mockImplementation((_dir: string, callback: FsWatchCallback) => {
    fsWatchCallbacks.push(callback)
    const watcher: FakeFsWatcher = Object.assign(new EventEmitter(), { close: vi.fn() })
    fsWatchers.push(watcher)
    return watcher
  })
  h.chokidarWatch
    .mockReset()
    .mockImplementation(() => Object.assign(new EventEmitter(), { close: vi.fn() }))
  h.startMihomoTraffic.mockReset().mockResolvedValue(undefined)
  h.startMihomoConnections.mockReset().mockResolvedValue(undefined)
  h.startMihomoLogs.mockReset().mockResolvedValue(undefined)
  h.startMihomoMemory.mockReset().mockResolvedValue(undefined)
  h.stopMihomoConnections.mockReset()
  h.stopMihomoTraffic.mockReset()
  h.stopMihomoLogs.mockReset()
  h.stopMihomoMemory.mockReset()
  h.cleanupWindowsNamedPipes.mockReset().mockResolvedValue(undefined)
  h.getAppConfig.mockReset().mockResolvedValue({
    core: 'mihomo',
    autoSetDNS: true,
    diffWorkDir: false,
    mihomoCpuPriority: 'PRIORITY_NORMAL',
    coreStartupMode: 'log',
    testProfileOnStart: false
  })
  h.getControledMihomoConfig.mockReset().mockResolvedValue({ tun: { enable: true } })
  h.getProfileItem.mockReset().mockResolvedValue({ id: 'A', ageSecretKey: undefined })
  h.patchControledMihomoConfig.mockReset().mockResolvedValue(undefined)
  h.mihomoHotReloadConfig.mockReset().mockResolvedValue(undefined)
  h.manageSmartOverride.mockReset().mockResolvedValue(undefined)
  h.generateProfile.mockReset().mockResolvedValue({ profileId: 'A', dnsGuard: undefined })
  h.ensureRuntimeFiles.mockReset().mockResolvedValue(undefined)
  h.cleanupSocketFile.mockReset().mockResolvedValue(undefined)
  h.waitForCoreReady.mockReset().mockResolvedValue(undefined)
  h.getAxios.mockReset().mockResolvedValue({})
  h.syncControlDnsAfterApply.mockReset().mockResolvedValue(undefined)
  h.setPublicDNS.mockReset().mockResolvedValue(undefined)
  h.recoverDNS.mockReset().mockResolvedValue(undefined)
  h.spawn.mockReset().mockImplementation((command: string) => {
    const proc = createFakeProcess()
    if (command !== 'sh') coreProcs.push(proc)
    return proc
  })
  h.uploadRuntimeConfigIfChanged.mockReset().mockResolvedValue(undefined)
  h.patchMihomoConfig.mockReset().mockImplementation(async () => {
    h.events.push('log level restored')
  })
})

afterEach(() => vi.useRealTimers())

describe('completeCoreStartup', () => {
  it('refreshes the proxy groups without waiting for the Gist upload', async () => {
    let finishUpload = (): void => {}
    h.uploadRuntimeConfigIfChanged.mockReturnValue(
      new Promise<void>((resolve) => {
        finishUpload = () => {
          h.events.push('gist uploaded')
          resolve()
        }
      })
    )
    const { completeCoreStartup } = await import('./manager')

    const done = completeCoreStartup('warning')
    // The upload needs two GitHub requests through the proxy and can take seconds.
    await vi.waitFor(() => expect(h.events).toContain('rulesUpdated'))

    expect(h.events).toEqual(['log level restored', 'groupsUpdated', 'rulesUpdated'])
    expect(h.patchMihomoConfig).toHaveBeenCalledWith({ 'log-level': 'warning' })

    finishUpload()
    await done
    expect(h.events.at(-1)).toBe('gist uploaded')
  })

  it('still refreshes the proxy groups when the Gist upload fails', async () => {
    h.uploadRuntimeConfigIfChanged.mockRejectedValue(new Error('github unreachable'))
    const { completeCoreStartup } = await import('./manager')

    await expect(completeCoreStartup('info')).resolves.toBeUndefined()

    expect(h.events).toEqual(['log level restored', 'groupsUpdated', 'rulesUpdated'])
    expect(h.warn).toHaveBeenCalledWith(
      'Failed to sync runtime config to Gist',
      expect.objectContaining({ message: 'github unreachable' })
    )
  })

  it('refreshes the proxy groups even when the log level cannot be restored', async () => {
    h.patchMihomoConfig.mockRejectedValue(new Error('core not ready'))
    const { completeCoreStartup } = await import('./manager')

    await expect(completeCoreStartup('info')).rejects.toThrow('core not ready')

    expect(h.events).toEqual(['groupsUpdated', 'rulesUpdated'])
  })
})

describe('core startup readiness', () => {
  it('completes startup when API and provider lines arrive in the same chunk', async () => {
    const { startCore } = await import('./manager')
    const ready = startCore()
    await vi.waitFor(() => expect(coreProcs).toHaveLength(1))

    const transport = process.platform === 'win32' ? 'pipe' : 'unix'
    coreProcs[0].stdout.emit(
      'data',
      Buffer.from(
        `RESTful API ${transport} listening at /test/mihomo.sock\nStart initial compatible provider default\n`
      )
    )

    const startPromises = await ready
    expect(startPromises).toHaveLength(1)
    await startPromises[0]

    expect(h.patchMihomoConfig).not.toHaveBeenCalled()
    expect(h.events).toEqual(['groupsUpdated', 'rulesUpdated'])
  })

  it('detects readiness when API and provider lines are split across chunks', async () => {
    const { startCore } = await import('./manager')
    const ready = startCore()
    await vi.waitFor(() => expect(coreProcs).toHaveLength(1))

    const transport = process.platform === 'win32' ? 'pipe' : 'unix'
    coreProcs[0].stdout.emit('data', Buffer.from(`RESTful API ${transport} list`))
    coreProcs[0].stdout.emit(
      'data',
      Buffer.from('ening at /test/mihomo.sock\nStart initial compatible ')
    )
    coreProcs[0].stdout.emit('data', Buffer.from('provider default\n'))

    const startPromises = await ready
    await startPromises[0]

    expect(h.patchMihomoConfig).not.toHaveBeenCalled()
    expect(h.events).toEqual(['groupsUpdated', 'rulesUpdated'])
  })

  it('completes once when provider readiness precedes duplicate lines and API readiness repeats', async () => {
    const { startCore } = await import('./manager')
    const ready = startCore()
    await vi.waitFor(() => expect(coreProcs).toHaveLength(1))

    emitProviderReady(coreProcs[0])
    emitProviderReady(coreProcs[0])
    expect(h.patchMihomoConfig).not.toHaveBeenCalled()

    emitApiReady(coreProcs[0])
    emitApiReady(coreProcs[0])
    const startPromises = await ready
    await startPromises[0]

    expect(h.waitForCoreReady).toHaveBeenCalledTimes(1)
    expect(h.patchMihomoConfig).not.toHaveBeenCalled()
  })

  it('rejects startup and kills the core when API streams fail to initialize', async () => {
    h.waitForCoreReady.mockRejectedValue(new Error('api unreachable'))
    const { startCore } = await import('./manager')
    const ready = startCore()
    await vi.waitFor(() => expect(coreProcs).toHaveLength(1))

    emitApiReady(coreProcs[0])
    await expect(ready).rejects.toThrow('api unreachable')

    expect(coreProcs[0].killed).toBe(true)
    expect(coreProcs[0].signalCode).toBe('SIGINT')
    expect(coreProcs[0].stdout.listenerCount('data')).toBe(0)
    expect(h.patchMihomoConfig).not.toHaveBeenCalled()
  })

  it('settles startup cleanly when the core closes before provider readiness', async () => {
    const { beginCoreInitialization, startCoreForStartup } = await import('./manager')
    beginCoreInitialization()
    const ready = startCoreForStartup()
    await vi.waitFor(() => expect(coreProcs).toHaveLength(1))
    emitApiReady(coreProcs[0])

    const startPromises = await ready
    const startupTask = startPromises[0]
    expect(h.patchMihomoConfig).not.toHaveBeenCalled()

    h.cleanupSocketFile.mockClear()
    coreProcs[0].emit('close', 1, null)
    await expect(startupTask).resolves.toBeUndefined()
    await vi.waitFor(() => expect(h.cleanupSocketFile).toHaveBeenCalled())

    expect(h.patchMihomoConfig).not.toHaveBeenCalled()
    expect(coreProcs[0].stdout.listenerCount('data')).toBe(1)
  })

  it.each(['cancelled', 'failed'])(
    'waits for a %s startup to exit before spawning a replacement',
    async (outcome) => {
      const { startCore, restartCore, stopCore } = await import('./manager')
      const starting = startCore()
      await vi.waitFor(() => expect(coreProcs).toHaveLength(1))
      const previous = coreProcs[0]
      previous.kill = () => {
        previous.killed = true
        return true
      }
      if (outcome === 'failed') {
        h.waitForCoreReady.mockRejectedValueOnce(new Error('api unreachable'))
        emitApiReady(previous)
        await expect(starting).rejects.toThrow('api unreachable')
      }
      const restarting = restartCore()
      if (outcome === 'cancelled') {
        await expect(starting).rejects.toThrow('cancelled by a stop request')
      }
      await settleMicrotasks()
      expect(previous.killed).toBe(true)
      expect(coreProcs).toHaveLength(1)

      previous.exitCode = 0
      await vi.waitFor(() => expect(coreProcs).toHaveLength(2))
      emitApiReady(coreProcs[1])
      await restarting
      await stopCore()
    }
  )

  it('settles startup cleanly when stopCore cancels it before provider readiness', async () => {
    const { startCore, stopCore } = await import('./manager')
    const ready = startCore()
    await vi.waitFor(() => expect(coreProcs).toHaveLength(1))
    emitApiReady(coreProcs[0])

    const startPromises = await ready
    expect(h.patchMihomoConfig).not.toHaveBeenCalled()

    await stopCore()
    await expect(startPromises[0]).resolves.toBeUndefined()

    expect(h.patchMihomoConfig).not.toHaveBeenCalled()
    expect(coreProcs[0].killed).toBe(true)
    expect(coreProcs[0].stdout.listenerCount('data')).toBe(0)
  })
})

describe('post-up startup', () => {
  it('starts API streams and completes startup when the post-up hook fires', async () => {
    const { starting } = await startPostUpCore()
    expect(h.patchMihomoConfig).not.toHaveBeenCalled()
    expect(h.waitForCoreReady).not.toHaveBeenCalled()

    h.getControledMihomoConfig.mockResolvedValue({ 'log-level': 'debug' })
    triggerPostUpHook()
    const startPromises = await starting
    expect(startPromises).toHaveLength(1)
    await startPromises[0]

    expect(h.waitForCoreReady).toHaveBeenCalledTimes(1)
    expect(h.startMihomoTraffic).toHaveBeenCalledTimes(1)
    expect(h.startMihomoConnections).toHaveBeenCalledTimes(1)
    expect(h.startMihomoLogs).toHaveBeenCalledTimes(1)
    expect(h.startMihomoMemory).toHaveBeenCalledTimes(1)
    expect(h.patchMihomoConfig).toHaveBeenCalledTimes(1)
    expect(h.patchMihomoConfig).toHaveBeenCalledWith({ 'log-level': 'debug' })
    expect(fsWatchers[0].close).toHaveBeenCalled()
  })

  it('handles a failed log-level restore without an unhandled rejection', async () => {
    h.patchMihomoConfig.mockRejectedValue(new Error('core not ready'))
    const { starting } = await startPostUpCore()

    h.getControledMihomoConfig.mockResolvedValue({ 'log-level': 'debug' })
    triggerPostUpHook()
    const startPromises = await starting
    await expect(startPromises[0]).resolves.toBeUndefined()

    expect(h.warn).toHaveBeenCalledWith(
      'Failed to complete core startup',
      expect.objectContaining({ message: 'core not ready' })
    )
    expect(h.events).toEqual(['groupsUpdated', 'rulesUpdated'])
  })

  it('cleans up the post-up watcher and timeout when stopCore cancels startup', async () => {
    vi.useFakeTimers()
    h.getAppConfig.mockResolvedValue({
      core: 'mihomo',
      autoSetDNS: true,
      diffWorkDir: false,
      mihomoCpuPriority: 'PRIORITY_NORMAL',
      coreStartupMode: 'post-up',
      testProfileOnStart: false
    })
    const { startCore, stopCore } = await import('./manager')
    const starting = startCore()
    await settleMicrotasks()

    expect(coreProcs).toHaveLength(1)
    expect(fsWatchers).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(1)

    const startingRejection = expect(starting).rejects.toThrow('cancelled by a stop request')
    await stopCore()
    await startingRejection

    expect(fsWatchers[0].close).toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('initCoreWatcher', () => {
  it('does not register the removed restartCore IPC listener', async () => {
    const { initCoreWatcher } = await import('./manager')
    initCoreWatcher()

    expect(h.chokidarWatch).toHaveBeenCalledTimes(1)
    expect(h.ipcMainOn).not.toHaveBeenCalled()
    expect(h.ipcMainRemoveAllListeners).not.toHaveBeenCalled()
  })
})

describe('restartCore', () => {
  beforeEach(() => {
    h.getControledMihomoConfig.mockResolvedValue({ 'log-level': 'info', tun: { enable: false } })
  })

  it('runs one queued restart after the in-flight one and merges concurrent requests', async () => {
    const platform = process.platform
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    try {
      h.getAppConfig.mockResolvedValue({
        core: 'mihomo',
        autoSetDNS: true,
        diffWorkDir: true,
        mihomoCpuPriority: 'PRIORITY_NORMAL',
        coreStartupMode: 'log',
        testProfileOnStart: false
      })
      const { restartCore } = await import('./manager')

      const first = restartCore()
      await vi.waitFor(() => expect(coreProcs).toHaveLength(1))

      h.generateProfile.mockResolvedValue({ profileId: 'B', dnsGuard: undefined })
      const queued = restartCore(false)
      const merged = restartCore(true)
      expect(merged).toBe(queued)

      emitApiReady(coreProcs[0])
      await expect(first).resolves.toBeUndefined()
      expect(h.generateProfile).toHaveBeenCalledTimes(1)

      await vi.waitFor(() => expect(coreProcs).toHaveLength(2))
      expect(h.generateProfile).toHaveBeenCalledTimes(2)
      expect(h.spawn).toHaveBeenLastCalledWith(
        '/test/core/mihomo',
        expect.arrayContaining(['-d', '/test/work/B']),
        expect.anything()
      )
      // 排队的重启合并了 forceStop=true：darwin 下不再走 recoverDNS 分支
      expect(h.recoverDNS).toHaveBeenCalledTimes(1)

      emitApiReady(coreProcs[1])
      await expect(queued).resolves.toBeUndefined()
    } finally {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true })
    }
  })

  it('still runs the queued restart when the in-flight restart fails', async () => {
    const { restartCore } = await import('./manager')

    const first = restartCore()
    await vi.waitFor(() => expect(coreProcs).toHaveLength(1))
    h.generateProfile.mockResolvedValue({ profileId: 'B', dnsGuard: undefined })
    const queued = restartCore()

    const firstRejection = expect(first).rejects.toThrow('interrupted by restart')
    coreProcs[0].emit('close', 1, null)
    await firstRejection

    await vi.waitFor(() => expect(coreProcs).toHaveLength(2))
    expect(h.generateProfile).toHaveBeenCalledTimes(2)
    emitApiReady(coreProcs[1])
    await expect(queued).resolves.toBeUndefined()
  })

  it('cancels the queued restart once the application is shutting down', async () => {
    const { restartCore, stopCoreForExit } = await import('./manager')

    const first = restartCore()
    await vi.waitFor(() => expect(coreProcs).toHaveLength(1))
    const queued = restartCore()

    const firstRejection = expect(first).rejects.toThrow('cancelled by a stop request')
    const queuedRejection = expect(queued).rejects.toThrow('shutting down')
    await stopCoreForExit()

    await firstRejection
    await queuedRejection
    expect(coreProcs).toHaveLength(1)
  })

  it('does not drop restartCore() requested during the automatic restart after an unexpected exit', async () => {
    const { restartCore, startCore } = await import('./manager')

    const ready = startCore()
    await vi.waitFor(() => expect(coreProcs).toHaveLength(1))
    emitApiReady(coreProcs[0])
    await ready

    coreProcs[0].emit('close', 1, null)
    await vi.waitFor(() => expect(coreProcs).toHaveLength(2))
    expect(h.generateProfile).toHaveBeenCalledTimes(2)

    h.generateProfile.mockResolvedValue({ profileId: 'C', dnsGuard: undefined })
    const queued = restartCore()
    emitApiReady(coreProcs[1])
    await vi.waitFor(() => expect(coreProcs).toHaveLength(3))
    expect(h.generateProfile).toHaveBeenCalledTimes(3)

    emitApiReady(coreProcs[2])
    await expect(queued).resolves.toBeUndefined()
  })
})

describe('createTunErrorHandler', () => {
  it('disables TUN, updates UI/tray, and shows dialog on permission error without reloading', async () => {
    vi.useFakeTimers()
    const { createTunErrorHandler } = await import('./manager')
    await createTunErrorHandler(() => true).handle('Start TUN listening error: Access is denied.')
    await vi.advanceTimersByTimeAsync(5000)

    expect(h.patchControledMihomoConfig).toHaveBeenCalledWith({ tun: { enable: false } })
    expect(h.events).toEqual(['controledMihomoConfigUpdated'])
    expect(h.emit).toHaveBeenCalledWith('updateTrayMenu')
    expect(h.showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({ detail: 'Start TUN listening error: Access is denied.' })
    )
    expect(h.mihomoHotReloadConfig).not.toHaveBeenCalled()
  })

  it('waits during brief Wi-Fi offline, recovers online, and stops after offline timeout', async () => {
    vi.useFakeTimers()
    const { createTunErrorHandler } = await import('./manager')
    const handler = createTunErrorHandler(() => true)

    h.online = false
    await handler.handle('Start TUN listening error: no such network interface')
    await vi.advanceTimersByTimeAsync(4000)
    expect(h.mihomoHotReloadConfig).not.toHaveBeenCalled()

    h.online = true
    await vi.advanceTimersByTimeAsync(2000)
    expect(h.mihomoHotReloadConfig).toHaveBeenCalledTimes(1)
    expect(h.patchControledMihomoConfig).not.toHaveBeenCalled()

    h.mihomoHotReloadConfig.mockClear()
    h.online = false
    await createTunErrorHandler(() => true).handle('Start TUN listening error: network is down')
    await vi.advanceTimersByTimeAsync(15000)
    h.online = true
    await vi.advanceTimersByTimeAsync(4000)
    expect(h.mihomoHotReloadConfig).not.toHaveBeenCalled()
    expect(h.patchControledMihomoConfig).not.toHaveBeenCalled()
  })

  it('reloads once after 2000ms for transient error unless TUN disabled or disposed', async () => {
    vi.useFakeTimers()
    const { createTunErrorHandler } = await import('./manager')

    await createTunErrorHandler(() => true).handle('Start TUN listening error: device busy')
    await vi.advanceTimersByTimeAsync(1999)
    expect(h.mihomoHotReloadConfig).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(h.mihomoHotReloadConfig).toHaveBeenCalledTimes(1)
    expect(h.patchControledMihomoConfig).not.toHaveBeenCalled()

    h.mihomoHotReloadConfig.mockClear()
    h.getControledMihomoConfig.mockResolvedValueOnce({ tun: { enable: false } })
    await createTunErrorHandler(() => true).handle('Start TUN listening error: device busy')
    await vi.advanceTimersByTimeAsync(2000)
    expect(h.mihomoHotReloadConfig).not.toHaveBeenCalled()

    const disposed = createTunErrorHandler(() => true)
    await disposed.handle('Start TUN listening error: device busy')
    disposed.dispose()
    await vi.advanceTimersByTimeAsync(5000)
    expect(h.mihomoHotReloadConfig).not.toHaveBeenCalled()
  })

  it('disables TUN and notifies on persistent conflict after online reload (#2127)', async () => {
    vi.useFakeTimers()
    const { createTunErrorHandler } = await import('./manager')
    const handler = createTunErrorHandler(() => true)

    await handler.handle('Start TUN listening error: address already in use')
    await vi.advanceTimersByTimeAsync(2000)
    expect(h.mihomoHotReloadConfig).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(200)
    await handler.handle('Start TUN listening error: address already in use')
    expect(h.patchControledMihomoConfig).toHaveBeenCalledWith({ tun: { enable: false } })
    expect(h.showMessageBox).toHaveBeenCalledTimes(1)

    await handler.handle('Start TUN listening error: address already in use')
    await vi.advanceTimersByTimeAsync(5000)
    expect(h.mihomoHotReloadConfig).toHaveBeenCalledTimes(1)
    expect(h.showMessageBox).toHaveBeenCalledTimes(1)
  })
})

describe('startup log state machine and Tailscale/TUN observer integration', () => {
  it('completes startup once across same-chunk/split/out-of-order logs and ignores subsequent hot-reload provider logs', async () => {
    h.getControledMihomoConfig.mockResolvedValue({ 'log-level': 'silent', tun: { enable: false } })
    h.generateProfile.mockResolvedValue({
      profileId: 'A',
      dnsGuard: undefined,
      effectiveLogLevel: 'silent',
      startupLogLevelOverridden: true
    })

    const { startCore, stopCore } = await import('./manager')
    const transport = process.platform === 'win32' ? 'pipe' : 'unix'

    const startPromises = await (() => {
      const p = startCore()
      return vi
        .waitFor(() => expect(coreProcs).toHaveLength(1))
        .then(() => {
          // Out-of-order + same-chunk arrival, split across two pipe chunks
          coreProcs[0].stdout.emit('data', Buffer.from('Start initial compatible '))
          coreProcs[0].stdout.emit(
            'data',
            Buffer.from(
              `provider default\nRESTful API ${transport} listening at /test/mihomo.sock\n`
            )
          )
          return p
        })
    })()

    expect(startPromises).toHaveLength(1)
    await startPromises[0]

    expect(h.waitForMihomoLogsConnected).toHaveBeenCalledTimes(1)
    expect(h.patchMihomoConfig).toHaveBeenCalledTimes(1)
    expect(h.patchMihomoConfig).toHaveBeenCalledWith({ 'log-level': 'silent' })

    // Simulate runtime switch to info + hot-reload re-emitting provider log
    h.getControledMihomoConfig.mockResolvedValue({ 'log-level': 'info', tun: { enable: false } })
    h.patchMihomoConfig.mockClear()
    coreProcs[0].stdout.emit('data', Buffer.from('Start initial compatible provider default\n'))
    await new Promise((r) => setTimeout(r, 20))

    expect(h.patchMihomoConfig).not.toHaveBeenCalled()
    await stopCore()
  })

  it('re-reads live log-level before startup restoration so mid-boot user changes are preserved', async () => {
    h.getControledMihomoConfig.mockResolvedValue({ 'log-level': 'silent', tun: { enable: false } })
    h.generateProfile.mockResolvedValue({
      profileId: 'A',
      dnsGuard: undefined,
      effectiveLogLevel: 'silent',
      startupLogLevelOverridden: true
    })

    const { startCore, stopCore } = await import('./manager')
    const readyPromise = startCore()
    await vi.waitFor(() => expect(coreProcs).toHaveLength(1))

    emitApiReady(coreProcs[0])
    const startPromises = await readyPromise

    // User changes log-level to debug before initial provider finishes
    h.getControledMihomoConfig.mockResolvedValue({ 'log-level': 'debug', tun: { enable: false } })
    coreProcs[0].stdout.emit('data', Buffer.from('Start initial compatible provider default\n'))
    await startPromises[0]

    expect(h.patchMihomoConfig).toHaveBeenCalledWith({ 'log-level': 'debug' })
    await stopCore()
  })

  it('does not swallow API readiness when a startup chunk also contains a transient TUN error, and surfaces post-startup permission errors', async () => {
    const { startCore, stopCore } = await import('./manager')
    const transport = process.platform === 'win32' ? 'pipe' : 'unix'

    const readyPromise = startCore()
    await vi.waitFor(() => expect(coreProcs).toHaveLength(1))

    coreProcs[0].stdout.emit(
      'data',
      Buffer.from(
        `Start TUN listening error: device busy\nRESTful API ${transport} listening at /test/mihomo.sock\n`
      )
    )
    await expect(readyPromise).resolves.toHaveLength(1)

    // Post-startup runtime permission failure must disable TUN and show error dialog
    coreProcs[0].stdout.emit(
      'data',
      Buffer.from('configure tun interface: operation not permitted\n')
    )
    await vi.waitFor(() => expect(h.showMessageBox).toHaveBeenCalledTimes(1))
    expect(h.patchControledMihomoConfig).toHaveBeenCalledWith({ tun: { enable: false } })

    await stopCore()
  })

  it('delivers Tailscale auth notifications and Running dismissal via /logs observer bus even when stdout is silent, deduplicates across channels, and clears on stopCore', async () => {
    const { emitCoreApiLog } = await import('./coreLog')
    const { startCore, stopCore } = await import('./manager')

    const readyPromise = startCore()
    await vi.waitFor(() => expect(coreProcs).toHaveLength(1))
    emitApiReady(coreProcs[0])
    await readyPromise

    const loginLine =
      '[Tailscale](Tailscale) To start this tsnet server, restart with TS_AUTHKEY set, or go to: https://login.tailscale.com/a/silent123'
    // Emit on both stdout and /logs bus -> deduplicated to 1 notification
    coreProcs[0].stdout.emit('data', Buffer.from(`${loginLine}\n`))
    emitCoreApiLog({ type: 'info', payload: loginLine })
    expect(h.showNotification).toHaveBeenCalledTimes(1)
    expect(h.showNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'tailscale-auth:https://login.tailscale.com/a/silent123',
        persistent: true,
        url: 'https://login.tailscale.com/a/silent123'
      })
    )

    // AuthLoop Running completion on /logs bus dismisses the notification even with 0 stdout
    emitCoreApiLog({
      type: 'info',
      payload: '[Tailscale](Tailscale) AuthLoop: state is Running; done'
    })
    expect(h.dismissNotification).toHaveBeenCalledWith(
      'tailscale-auth:https://login.tailscale.com/a/silent123'
    )

    // Second auth URL cleared by stopCore()
    emitCoreApiLog({
      type: 'info',
      payload:
        '[Tailscale](NodeB) To start this tsnet server, restart with TS_AUTHKEY set, or go to: https://login.tailscale.com/a/second456'
    })
    expect(h.showNotification).toHaveBeenCalledTimes(2)

    await stopCore()
    expect(h.dismissNotification).toHaveBeenCalledWith(
      'tailscale-auth:https://login.tailscale.com/a/second456'
    )
  })

  it('aborts startup log-level restoration and settles completion promise when stopCore runs during startup completion', async () => {
    let resolveLogsConnected!: (connected: boolean) => void
    h.waitForMihomoLogsConnected.mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveLogsConnected = resolve
      })
    )
    h.getControledMihomoConfig.mockResolvedValue({ 'log-level': 'silent', tun: { enable: false } })
    h.generateProfile.mockResolvedValue({
      profileId: 'A',
      dnsGuard: undefined,
      effectiveLogLevel: 'silent',
      startupLogLevelOverridden: true
    })

    const { startCore, stopCore } = await import('./manager')
    const readyPromise = startCore()
    await vi.waitFor(() => expect(coreProcs).toHaveLength(1))

    emitApiReady(coreProcs[0])
    const startPromises = await readyPromise
    coreProcs[0].stdout.emit('data', Buffer.from('Start initial compatible provider default\n'))
    await vi.waitFor(() => expect(h.waitForMihomoLogsConnected).toHaveBeenCalledTimes(1))

    await stopCore()
    resolveLogsConnected(false)
    await expect(startPromises[0]).resolves.toBeUndefined()
    expect(h.patchMihomoConfig).not.toHaveBeenCalled()
    expect(h.uploadRuntimeConfigIfChanged).not.toHaveBeenCalled()
  })

  it('settles startup completion promise if stopCore runs between API readiness and initial provider readiness', async () => {
    const { startCore, stopCore } = await import('./manager')
    const readyPromise = startCore()
    await vi.waitFor(() => expect(coreProcs).toHaveLength(1))

    emitApiReady(coreProcs[0])
    const startPromises = await readyPromise

    await stopCore()
    await expect(startPromises[0]).resolves.toBeUndefined()
    expect(h.patchMihomoConfig).not.toHaveBeenCalled()
  })

  it('emits groupsUpdated immediately on controller + provider readiness before slow log-level patch, and falls back after 1500ms if provider log is absent', async () => {
    let resolveLogsConnected!: (connected: boolean) => void
    h.waitForMihomoLogsConnected.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        resolveLogsConnected = resolve
      })
    )
    h.getControledMihomoConfig.mockResolvedValue({ 'log-level': 'silent', tun: { enable: false } })
    h.generateProfile.mockResolvedValue({
      profileId: 'A',
      dnsGuard: undefined,
      effectiveLogLevel: 'silent',
      startupLogLevelOverridden: true
    })

    const { startCore, stopCore } = await import('./manager')
    const readyPromise = startCore()
    await vi.waitFor(() => expect(coreProcs).toHaveLength(1))

    emitApiReady(coreProcs[0])
    const startPromises = await readyPromise
    coreProcs[0].stdout.emit('data', Buffer.from('Start initial compatible provider default\n'))

    // groupsUpdated and rulesUpdated must fire BEFORE waitForMihomoLogsConnected / patchMihomoConfig finish
    await vi.waitFor(() => expect(h.events).toEqual(['groupsUpdated', 'rulesUpdated']))
    expect(h.patchMihomoConfig).not.toHaveBeenCalled()

    resolveLogsConnected(true)
    await startPromises[0]
    // No duplicate groupsUpdated/rulesUpdated emitted after log-level restoration
    expect(h.events).toEqual(['groupsUpdated', 'rulesUpdated', 'log level restored'])
    await stopCore()

    // Fallback path: profile without compatible providers omits 'Start initial compatible provider default'
    vi.useFakeTimers()
    h.events.length = 0
    h.patchMihomoConfig.mockClear()
    const fallbackReady = startCore()
    await vi.waitFor(() => expect(coreProcs).toHaveLength(2))
    emitApiReady(coreProcs[1])
    const fallbackPromises = await fallbackReady

    await vi.advanceTimersByTimeAsync(1499)
    expect(h.events).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    await fallbackPromises[0]
    expect(h.events).toEqual(['groupsUpdated', 'rulesUpdated', 'log level restored'])
    vi.useRealTimers()
    await stopCore()
  })
})

describe('Linux Helper lifecycle, detach/attach, and TUN elevation restart', () => {
  const originalPlatform = process.platform

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
  })

  it('launches bundled cores via Helper in service mode, coerces post-up to log readiness, and detaches in-place on keepCoreAlive', async () => {
    h.getAppConfig.mockResolvedValue({
      core: 'mihomo',
      autoSetDNS: true,
      diffWorkDir: false,
      mihomoCpuPriority: 'PRIORITY_NORMAL',
      coreStartupMode: 'post-up',
      testProfileOnStart: false
    })
    h.getControledMihomoConfig.mockResolvedValue({ 'log-level': 'info', tun: { enable: false } })
    h.resolveLinuxTunMode.mockReturnValue('service')
    h.helperClient.isReady.mockResolvedValue(true)

    let emitHelperEvent!: (ev: {
      seq: number
      ts: number
      type: 'stdout' | 'stderr' | 'exit'
      line?: string
    }) => void
    let streamAborted = false
    h.helperClient.start.mockImplementation(async ({ sessionId }) => ({
      sessionId,
      pid: 4242,
      controller: { type: 'unix', socketPath: '/run/clash-party/core-1000/mihomo-1.sock' }
    }))
    h.helperClient.streamEvents.mockImplementation((_sid, { onEvent }) => {
      emitHelperEvent = onEvent
      return () => {
        streamAborted = true
      }
    })

    const { getMihomoControllerEndpoint, keepCoreAlive, needsCoreRestartForTun, startCore } =
      await import('./manager')

    const readyPromise = startCore()
    await vi.waitFor(() => expect(h.helperClient.streamEvents).toHaveBeenCalledTimes(1))
    expect(h.spawn).not.toHaveBeenCalled()

    emitHelperEvent({
      seq: 1,
      ts: Date.now(),
      type: 'stdout',
      line: 'RESTful API unix listening at /run/clash-party/core-1000/mihomo-1.sock'
    })
    emitHelperEvent({
      seq: 2,
      ts: Date.now(),
      type: 'stdout',
      line: 'Start initial compatible provider default'
    })

    const startPromises = await readyPromise
    await startPromises[0]

    expect(getMihomoControllerEndpoint()).toEqual({
      type: 'unix',
      socketPath: '/run/clash-party/core-1000/mihomo-1.sock'
    })
    await expect(needsCoreRestartForTun()).resolves.toBe(false)

    // Detach failure keeps active lease alive instead of orphaning streams
    h.helperClient.detach.mockRejectedValueOnce(new Error('detach failed'))
    await expect(keepCoreAlive()).resolves.toBe(false)
    expect(h.showErrorBoxAsync).toHaveBeenCalledTimes(1)
    expect(streamAborted).toBe(false)

    // In-place detach succeeds without spawning a detached DirectCoreLauncher
    await expect(keepCoreAlive()).resolves.toBe(true)
    expect(h.helperClient.detach).toHaveBeenCalledTimes(2)
    expect(streamAborted).toBe(true)
    expect(h.spawn).not.toHaveBeenCalled()
  })

  it('re-attaches a matching running_detached Helper session on startup and stops a mismatched one', async () => {
    h.existsSync.mockImplementation((p) => p === '/run/clash-party/helper.sock')
    h.resolveLinuxTunMode.mockReturnValue('service')
    h.helperClient.isReady.mockResolvedValue(true)
    h.helperClient.status.mockResolvedValue({
      state: 'running_detached',
      session: {
        sessionId: 'detached-session-1',
        coreName: 'mihomo',
        pid: 5150,
        startedAt: '2026-12-12T00:00:00Z',
        controller: { type: 'unix', socketPath: '/run/clash-party/core-1000/detached.sock' }
      }
    })
    h.helperClient.attach.mockResolvedValue({
      sessionId: 'detached-session-1',
      pid: 5150,
      controller: { type: 'unix', socketPath: '/run/clash-party/core-1000/detached.sock' },
      state: 'running_attached',
      lastSeq: 12
    })

    const callOrder: string[] = []
    h.ensureRuntimeFiles.mockImplementation(async () => {
      callOrder.push('ensureRuntimeFiles')
    })
    h.validateTunPermissionsOnStartup.mockImplementation(async (_restart, opts) => {
      callOrder.push(`validateTun:${Boolean(opts?.skipHotPatch)}`)
    })

    const { getMihomoControllerEndpoint, startCoreForStartup, stopCore } = await import('./manager')
    const startPromises = await startCoreForStartup()
    await startPromises[0]

    expect(callOrder.slice(0, 2)).toEqual(['ensureRuntimeFiles', 'validateTun:true'])
    expect(h.helperClient.attach).toHaveBeenCalledWith('detached-session-1')
    expect(h.helperClient.start).not.toHaveBeenCalled()
    expect(h.generateProfile).toHaveBeenCalledWith(undefined, { ensureStartupLogLevel: false })
    expect(h.helperClient.streamEvents).toHaveBeenCalledWith(
      'detached-session-1',
      expect.objectContaining({ after: 12 })
    )
    expect(getMihomoControllerEndpoint()).toEqual({
      type: 'unix',
      socketPath: '/run/clash-party/core-1000/detached.sock'
    })

    await stopCore()
    expect(h.helperClient.stop).toHaveBeenCalledWith('detached-session-1', false, 4500)

    // Mismatched core (user switched to mihomo-specific before authorizing it) stops detached session and spawns direct core
    h.helperClient.stop.mockClear()
    h.getAppConfig.mockResolvedValue({
      core: 'mihomo-specific',
      autoSetDNS: true,
      diffWorkDir: false,
      mihomoCpuPriority: 'PRIORITY_NORMAL',
      coreStartupMode: 'log',
      testProfileOnStart: false
    })
    h.helperClient.isReady.mockResolvedValue(false)

    const mismatchReady = startCoreForStartup()
    await vi.waitFor(() => expect(coreProcs).toHaveLength(1))
    expect(h.helperClient.stop).toHaveBeenCalledWith('detached-session-1')
    emitApiReady(coreProcs[0])
    await mismatchReady
    await stopCore()
  })

  it('aborts tryAttachExistingHelperCore without falling into prepareCore when stopCoreForExit runs mid-attach', async () => {
    h.existsSync.mockImplementation((p) => p === '/run/clash-party/helper.sock')
    h.resolveLinuxTunMode.mockReturnValue('service')
    h.helperClient.isReady.mockResolvedValue(true)
    h.helperClient.status.mockResolvedValue({
      state: 'running_detached',
      session: {
        sessionId: 'detached-shutdown-1',
        coreName: 'mihomo',
        pid: 6160,
        startedAt: '2026-12-12T00:00:00Z',
        controller: { type: 'unix', socketPath: '/run/clash-party/core-1000/shutdown.sock' }
      }
    })
    h.helperClient.attach.mockResolvedValue({
      sessionId: 'detached-shutdown-1',
      pid: 6160,
      controller: { type: 'unix', socketPath: '/run/clash-party/core-1000/shutdown.sock' },
      state: 'running_attached',
      lastSeq: 5
    })

    let releaseProbe!: () => void
    h.waitForCoreReady.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releaseProbe = resolve
        })
    )

    const { startCoreForStartup, stopCoreForExit } = await import('./manager')
    const startupPromise = startCoreForStartup()
    await vi.waitFor(() => expect(h.waitForCoreReady).toHaveBeenCalledTimes(1))

    const exitPromise = stopCoreForExit()
    releaseProbe()

    await expect(startupPromise).rejects.toThrow('shutting down')
    await exitPromise
    expect(h.helperClient.start).not.toHaveBeenCalled()
    expect(h.spawn).not.toHaveBeenCalled()
  })

  it('reports needsCoreRestartForTun only when running direct core and systemd helper becomes authorized', async () => {
    h.getControledMihomoConfig.mockResolvedValue({ 'log-level': 'info', tun: { enable: false } })
    h.resolveLinuxTunMode.mockReturnValue('service')
    h.helperClient.isReady.mockResolvedValue(false)

    const { needsCoreRestartForTun, restartCore, startCore, stopCore } = await import('./manager')
    const ready = startCore()
    await vi.waitFor(() => expect(coreProcs).toHaveLength(1))
    emitApiReady(coreProcs[0])
    await ready

    // Still unprivileged (helper not ready or unsupported) -> no futile restart
    await expect(needsCoreRestartForTun()).resolves.toBe(false)
    h.resolveLinuxTunMode.mockReturnValueOnce('unsupported')
    await expect(needsCoreRestartForTun()).resolves.toBe(false)

    // Newly ready service helper while running direct core -> restart onto HelperCoreLauncher required
    h.helperClient.isReady.mockResolvedValue(true)
    await expect(needsCoreRestartForTun()).resolves.toBe(true)

    // After restarting onto HelperCoreLauncher, hot-patching TUN no longer needs a restart
    let emitHelperEvent!: (ev: {
      seq: number
      ts: number
      type: 'stdout' | 'stderr' | 'exit'
      line?: string
    }) => void
    h.helperClient.start.mockImplementation(async ({ sessionId }) => ({
      sessionId,
      pid: 8080,
      controller: { type: 'unix', socketPath: '/run/clash-party/core-1000/mihomo-hotpatch.sock' }
    }))
    h.helperClient.streamEvents.mockImplementation((_sid, { onEvent }) => {
      emitHelperEvent = onEvent
      return () => {}
    })

    const restarted = restartCore()
    await vi.waitFor(() => expect(h.helperClient.streamEvents).toHaveBeenCalledTimes(1))
    emitHelperEvent({
      seq: 1,
      ts: Date.now(),
      type: 'stdout',
      line: 'RESTful API unix listening at /run/clash-party/core-1000/mihomo-hotpatch.sock'
    })
    emitHelperEvent({
      seq: 2,
      ts: Date.now(),
      type: 'stdout',
      line: 'Start initial compatible provider default'
    })
    await restarted

    await expect(needsCoreRestartForTun()).resolves.toBe(false)
    await stopCore()
  })

  it('preserves TUN when service uninstall is cancelled, and disables TUN + restarts onto DirectCoreLauncher after uninstall succeeds', async () => {
    h.getControledMihomoConfig.mockResolvedValue({ 'log-level': 'info', tun: { enable: true } })
    h.resolveLinuxTunMode.mockReturnValue('service')
    h.helperClient.isReady.mockResolvedValue(true)

    let emitHelperEvent!: (ev: {
      seq: number
      ts: number
      type: 'stdout' | 'stderr' | 'exit'
      line?: string
      code?: number | null
    }) => void
    h.helperClient.start.mockImplementation(async ({ sessionId }) => ({
      sessionId,
      pid: 7070,
      controller: { type: 'unix', socketPath: '/run/clash-party/core-1000/mihomo-uninstall.sock' }
    }))
    h.helperClient.streamEvents.mockImplementation((_sid, { onEvent }) => {
      emitHelperEvent = onEvent
      return () => {}
    })

    const { startCore, stopCore, uninstallTunService } = await import('./manager')
    const readyPromise = startCore()
    await vi.waitFor(() => expect(h.helperClient.streamEvents).toHaveBeenCalledTimes(1))
    emitHelperEvent({
      seq: 1,
      ts: Date.now(),
      type: 'stdout',
      line: 'RESTful API unix listening at /run/clash-party/core-1000/mihomo-uninstall.sock'
    })
    emitHelperEvent({
      seq: 2,
      ts: Date.now(),
      type: 'stdout',
      line: 'Start initial compatible provider default'
    })
    const startPromises = await readyPromise
    await startPromises[0]

    // 1. User cancels authentication -> TUN stays enabled and core keeps running via Helper
    h.uninstallLinuxTunService.mockRejectedValueOnce(new Error('Authentication cancelled'))
    await expect(uninstallTunService()).rejects.toThrow('Authentication cancelled')
    expect(h.patchControledMihomoConfig).not.toHaveBeenCalled()
    expect(coreProcs).toHaveLength(0)

    // 2. User approves uninstall -> systemctl stops helper (emitting exit mid-uninstall), TUN disabled after auth, 1 clean restart onto DirectCoreLauncher
    h.uninstallLinuxTunService.mockImplementation(async () => {
      h.helperClient.isReady.mockResolvedValue(false)
      emitHelperEvent({ seq: 3, ts: Date.now(), type: 'exit', code: 0 })
    })
    h.patchControledMihomoConfig.mockImplementation(async () => {
      h.getControledMihomoConfig.mockResolvedValue({ 'log-level': 'info', tun: { enable: false } })
    })

    const uninstallPromise = uninstallTunService()
    await vi.waitFor(() => expect(coreProcs).toHaveLength(1))
    emitApiReady(coreProcs[0])
    await uninstallPromise

    expect(h.patchControledMihomoConfig).toHaveBeenCalledWith(
      { tun: { enable: false } },
      { skipHotPatch: true }
    )
    expect(h.emit).toHaveBeenCalledWith('updateTrayMenu')
    expect(h.emit).toHaveBeenCalledWith('updateFloatingWindow')
    await vi.waitFor(() => expect(h.updateTrayIcon).toHaveBeenCalledTimes(1))
    expect(h.uninstallLinuxTunService).toHaveBeenCalledTimes(2)
    expect(coreProcs).toHaveLength(1)

    await stopCore()
  })
})
