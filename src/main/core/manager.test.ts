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
  warn: vi.fn()
}))

vi.mock('chokidar', () => ({ default: {} }))
vi.mock('electron', () => ({
  app: {},
  dialog: { showMessageBox: h.showMessageBox },
  ipcMain: { emit: h.emit, on: vi.fn(), removeAllListeners: vi.fn() },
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
  mihomoWorkDir: () => '/test/work'
}))
vi.mock('../resolve/gistApi', () => ({
  uploadRuntimeConfigIfChanged: h.uploadRuntimeConfigIfChanged
}))
vi.mock('../resolve/trafficMonitor', () => ({}))
vi.mock('../sys/sysproxy', () => ({}))
vi.mock('../utils/init', () => ({
  ensureRuntimeFiles: h.ensureRuntimeFiles,
  safeShowErrorBox: vi.fn()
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
  startMihomoTraffic: vi.fn(),
  startMihomoConnections: vi.fn(),
  startMihomoLogs: vi.fn(),
  startMihomoMemory: vi.fn(),
  stopMihomoConnections: vi.fn(),
  stopMihomoTraffic: vi.fn(),
  stopMihomoLogs: vi.fn(),
  stopMihomoMemory: vi.fn()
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
  cleanupWindowsNamedPipes: vi.fn(),
  validateWindowsPipeAccess: vi.fn(),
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

let nextPid = 900000
let coreProcs: FakeProc[] = []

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

beforeEach(() => {
  vi.useRealTimers()
  vi.resetModules()
  coreProcs = []
  h.events.length = 0
  h.online = true
  h.warn.mockReset()
  h.emit.mockReset()
  h.showMessageBox.mockReset().mockResolvedValue({ response: 0 })
  h.showNotification.mockReset()
  h.dismissNotification.mockReset()
  h.waitForMihomoLogsConnected.mockReset().mockResolvedValue(true)
  vi.mocked(parseTailscaleLog).mockClear()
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
})
