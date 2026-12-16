import { EventEmitter } from 'events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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
  emit: vi.fn(),
  warn: vi.fn(),
  ipcMainOn: vi.fn(),
  ipcMainRemoveAllListeners: vi.fn(),
  watch: vi.fn(),
  existsSync: vi.fn(),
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
  mihomoCoreDir: () => '/test/core',
  mihomoCorePath: () => '/test/core/mihomo',
  mihomoProfileWorkDir: (id: string) => `/test/work/${id}`,
  mihomoTestDir: () => '/test/check',
  mihomoWorkConfigPath: (id: string) => `/test/work/${id}/config.yaml`,
  mihomoWorkDir: () => '/test/work',
  specificCoreDir: () => '/test/specific-core'
}))
vi.mock('../resolve/gistApi', () => ({
  uploadRuntimeConfigIfChanged: h.uploadRuntimeConfigIfChanged
}))
vi.mock('../resolve/trafficMonitor', () => ({}))
vi.mock('../sys/sysproxy', () => ({}))
vi.mock('../utils/init', () => ({
  ensureRuntimeFiles: h.ensureRuntimeFiles,
  showErrorBoxAsync: vi.fn()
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
  dismissNotification: vi.fn(),
  showNotification: vi.fn()
}))
vi.mock('./mihomoApi', () => ({
  patchMihomoConfig: h.patchMihomoConfig,
  mihomoHotReloadConfig: h.mihomoHotReloadConfig,
  getAxios: h.getAxios,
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
vi.mock('./permissions', () => ({
  setStopCoreBeforeAdminRestart: vi.fn(),
  checkAdminRestartForTun: vi.fn(),
  getSessionAdminStatus: () => false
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
vi.mock('./tailscale-auth', () => ({ parseTailscaleLog: () => undefined }))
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

    expect(h.patchMihomoConfig).toHaveBeenCalledTimes(1)
    expect(h.patchMihomoConfig).toHaveBeenCalledWith({ 'log-level': 'info' })
    expect(h.events).toEqual(['log level restored', 'groupsUpdated', 'rulesUpdated'])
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

    expect(h.patchMihomoConfig).toHaveBeenCalledTimes(1)
    expect(h.events).toEqual(['log level restored', 'groupsUpdated', 'rulesUpdated'])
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
    expect(h.patchMihomoConfig).toHaveBeenCalledTimes(1)
  })

  it('rejects startup and kills the core when API streams fail to initialize', async () => {
    h.waitForCoreReady.mockRejectedValue(new Error('api unreachable'))
    const { startCore } = await import('./manager')
    const ready = startCore()
    await vi.waitFor(() => expect(coreProcs).toHaveLength(1))

    emitApiReady(coreProcs[0])
    await expect(ready).rejects.toThrow('api unreachable')

    expect(coreProcs[0].killed).toBe(true)
    expect(coreProcs[0].signalCode).toBe('SIGTERM')
    expect(coreProcs[0].stdout.listenerCount('data')).toBe(1)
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

  it('waits for a cancelled startup to exit before spawning a replacement', async () => {
    const { startCore, restartCore } = await import('./manager')
    const starting = startCore()
    await vi.waitFor(() => expect(coreProcs).toHaveLength(1))
    const previous = coreProcs[0]
    previous.kill = () => {
      previous.killed = true
      return true
    }
    const cancelled = expect(starting).rejects.toThrow('cancelled by a stop request')
    const restarting = restartCore()
    await cancelled
    await settleMicrotasks()
    expect(previous.killed).toBe(true)
    expect(coreProcs).toHaveLength(1)

    previous.exitCode = 0
    await vi.waitFor(() => expect(coreProcs).toHaveLength(2))
    emitApiReady(coreProcs[1])
    await restarting
  })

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
    expect(coreProcs[0].stdout.listenerCount('data')).toBe(1)
  })
})

describe('post-up startup', () => {
  it('starts API streams and completes startup when the post-up hook fires', async () => {
    const { starting } = await startPostUpCore()
    expect(h.patchMihomoConfig).not.toHaveBeenCalled()
    expect(h.waitForCoreReady).not.toHaveBeenCalled()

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
    expect(h.patchMihomoConfig).toHaveBeenCalledWith({ 'log-level': 'info' })
    expect(fsWatchers[0].close).toHaveBeenCalled()
  })

  it('handles a failed log-level restore without an unhandled rejection', async () => {
    h.patchMihomoConfig.mockRejectedValue(new Error('core not ready'))
    const { starting } = await startPostUpCore()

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
