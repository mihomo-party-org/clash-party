import { EventEmitter } from 'events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setProcessCoreLogAttached, subscribeCoreApiLogs } from './coreLog'
import type { ControllerEndpoint } from './controller'

class FakeWebSocket extends EventEmitter {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3

  readonly url: string
  readonly options?: Record<string, unknown>
  readyState = FakeWebSocket.CONNECTING
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: ((error?: unknown) => void) | null = null
  closedCount = 0
  terminatedCount = 0

  constructor(url: string, options?: Record<string, unknown>) {
    super()
    this.url = url
    this.options = options
    h.sockets.push(this)
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN
    this.onopen?.()
  }

  emitFrame(frame: unknown): void {
    this.onmessage?.({ data: typeof frame === 'string' ? frame : JSON.stringify(frame) })
  }

  close(): void {
    this.closedCount++
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.()
  }

  terminate(): void {
    this.terminatedCount++
    const wasConnecting = this.readyState === FakeWebSocket.CONNECTING
    this.readyState = FakeWebSocket.CLOSED
    if (!wasConnecting) return
    // Like ws: aborting the handshake emits 'error' on the next tick. With no 'error'
    // listener, Node throws it as an uncaught exception in the main process.
    process.nextTick(() => {
      if (this.listenerCount('error') === 0) {
        h.uncaughtSocketErrors++
        return
      }
      this.emit('error', new Error('WebSocket was closed before the connection was established'))
    })
  }
}

const h = vi.hoisted(() => ({
  sockets: [] as FakeWebSocket[],
  uncaughtSocketErrors: 0,
  rendererLogs: [] as IMihomoLogInfo[],
  fallbackWrites: [] as string[],
  fallbackStreamCreations: 0,
  axiosConfigs: [] as Record<string, unknown>[],
  controllerEndpoint: {
    type: 'unix',
    socketPath: '/tmp/test-mihomo.sock'
  } as ControllerEndpoint,
  getControledMihomoConfig: vi.fn(),
  clearTailscaleAuthNotifications: vi.fn(),
  generateProfile: vi.fn(),
  axiosGet: vi.fn(),
  axiosPut: vi.fn(),
  axiosPatch: vi.fn(),
  needsCoreRestartForTun: vi.fn(),
  restartCore: vi.fn()
}))

vi.mock('axios', () => ({
  default: {
    create: (config: Record<string, unknown>) => {
      h.axiosConfigs.push(config)
      return {
        get: h.axiosGet,
        put: h.axiosPut,
        patch: h.axiosPatch,
        interceptors: { response: { use: vi.fn() } }
      }
    }
  }
}))
vi.mock('../resolve/gistApi', () => ({ scheduleRuntimeConfigUpload: vi.fn() }))

vi.mock('ws', () => ({ default: FakeWebSocket }))
vi.mock('electron', () => ({ app: { isReady: () => true } }))
vi.mock('../window', () => ({
  mainWindow: {
    isVisible: () => true,
    webContents: {
      send: (channel: string, payload: IMihomoLogInfo) => {
        if (channel === 'mihomoLogs') h.rendererLogs.push(payload)
      }
    }
  }
}))
vi.mock('../resolve/tray', () => ({ tray: null }))
vi.mock('../resolve/floatingWindow', () => ({ floatingWindow: null }))
vi.mock('../traffic/recorder', () => ({ recordTrafficUsage: vi.fn() }))
vi.mock('../utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))
vi.mock('../utils/logFile', () => ({
  createCoreLogWritableStream: () => {
    h.fallbackStreamCreations++
    return {
      write: (chunk: string) => {
        h.fallbackWrites.push(chunk)
        return true
      }
    }
  }
}))
vi.mock('../utils/dirs', () => ({
  coreLogPath: () => '/tmp/core.log',
  mihomoWorkConfigPath: () => '/tmp/work/config.yaml'
}))
vi.mock('../config', () => ({
  getAppConfig: vi.fn().mockResolvedValue({}),
  getControledMihomoConfig: h.getControledMihomoConfig,
  manageSmartOverride: vi.fn()
}))
vi.mock('./factory', () => ({
  generateProfile: h.generateProfile,
  getRuntimeConfig: vi.fn()
}))
vi.mock('./dnsOverrideGuard', () => ({ syncControlDnsAfterApply: vi.fn() }))
vi.mock('./providerWatcher', () => ({ startProxyProviderWatcher: vi.fn() }))
vi.mock('./manager', () => ({
  clearTailscaleAuthNotifications: h.clearTailscaleAuthNotifications,
  getMihomoControllerEndpoint: () => h.controllerEndpoint,
  hasCoreProcess: () => true,
  needsCoreRestartForTun: h.needsCoreRestartForTun,
  restartCore: h.restartCore,
  syncUpgradedBlessedCore: vi.fn().mockResolvedValue(undefined)
}))

beforeEach(() => {
  h.sockets.length = 0
  h.uncaughtSocketErrors = 0
  h.rendererLogs.length = 0
  h.fallbackWrites.length = 0
  h.fallbackStreamCreations = 0
  h.axiosConfigs.length = 0
  h.controllerEndpoint = { type: 'unix', socketPath: '/tmp/test-mihomo.sock' }
  h.getControledMihomoConfig.mockReset().mockResolvedValue({ 'log-level': 'info' })
  h.clearTailscaleAuthNotifications.mockReset()
  h.generateProfile.mockReset().mockResolvedValue({ profileId: 'A', dnsGuard: undefined })
  h.axiosGet.mockReset()
  h.axiosPut.mockReset().mockResolvedValue(undefined)
  h.axiosPatch.mockReset().mockResolvedValue(undefined)
  h.needsCoreRestartForTun.mockReset().mockResolvedValue(false)
  h.restartCore.mockReset().mockResolvedValue(undefined)
  setProcessCoreLogAttached(true)
})

afterEach(async () => {
  const { stopMihomoLogs } = await import('./mihomoApi')
  stopMihomoLogs()
  setProcessCoreLogAttached(false)
})

it('requests keep-fixed only for group delay tests', async () => {
  const { mihomoGroupDelay, mihomoProxyDelay } = await import('./mihomoApi')
  const url = 'https://example.test/delay'

  await mihomoGroupDelay('Auto Test', url)
  expect(h.axiosGet).toHaveBeenCalledWith('/group/Auto%20Test/delay', {
    params: { url, timeout: 5000, 'keep-fixed': true }
  })

  await mihomoProxyDelay('Node', url)
  expect(h.axiosGet).toHaveBeenCalledWith('/proxies/Node/delay', {
    params: { url, timeout: 5000 }
  })
})

describe('stream sockets', () => {
  it('stops a stream whose WebSocket is still connecting without an uncaught error (#2371)', async () => {
    const { startMihomoTraffic, stopMihomoTraffic } = await import('./mihomoApi')
    await startMihomoTraffic()
    const socket = h.sockets.at(-1)
    expect(socket).toBeDefined()
    if (!socket) throw new Error('expected a WebSocket to have been created')
    expect(socket.readyState).toBe(FakeWebSocket.CONNECTING)

    stopMihomoTraffic()
    await new Promise((resolve) => setImmediate(resolve))

    expect(socket.terminatedCount).toBe(1)
    expect(h.uncaughtSocketErrors).toBe(0)
  })

  it('replaces a still-connecting WebSocket on reconnect without an uncaught error', async () => {
    const { startMihomoTraffic, stopMihomoTraffic } = await import('./mihomoApi')
    await startMihomoTraffic()
    const first = h.sockets.at(-1)
    expect(first).toBeDefined()
    if (!first) throw new Error('expected a WebSocket to have been created')
    await startMihomoTraffic()
    await new Promise((resolve) => setImmediate(resolve))

    expect(first.terminatedCount).toBe(1)
    expect(h.sockets.at(-1)).not.toBe(first)
    expect(h.uncaughtSocketErrors).toBe(0)
    stopMihomoTraffic()
  })
})

describe('mihomoLogs observer subscription and renderer filtering', () => {
  it('subscribes at info+ when user level is silent/warning/error so Tailscale and TUN observers still receive events', async () => {
    h.getControledMihomoConfig.mockResolvedValue({ 'log-level': 'silent' })
    const observed: IMihomoLogInfo[] = []
    const unsubscribe = subscribeCoreApiLogs((log) => observed.push(log))

    try {
      const { startMihomoLogs, waitForMihomoLogsConnected } = await import('./mihomoApi')
      await startMihomoLogs()

      expect(h.sockets).toHaveLength(1)
      expect(h.sockets[0].url).toBe('ws://localhost/logs?level=info')

      const waitPromise = waitForMihomoLogsConnected(500)
      h.sockets[0].open()
      await expect(waitPromise).resolves.toBe(true)

      const tailscaleFrame: IMihomoLogInfo = {
        type: 'info',
        payload:
          '[Tailscale](Tailscale) To start this tsnet server, restart with TS_AUTHKEY set, or go to: https://login.tailscale.com/a/xyz'
      }
      const tunErrorFrame: IMihomoLogInfo = {
        type: 'error',
        payload: 'Start TUN listening error: device busy'
      }

      h.sockets[0].emitFrame(tailscaleFrame)
      h.sockets[0].emitFrame(tunErrorFrame)

      expect(observed).toEqual([tailscaleFrame, tunErrorFrame])
      expect(h.rendererLogs).toEqual([])
    } finally {
      unsubscribe()
    }
  })

  it('updates filter threshold in-place without reconnecting across info/warning/error/silent, and reconnects only for debug', async () => {
    h.getControledMihomoConfig.mockResolvedValue({ 'log-level': 'info' })
    const { startMihomoLogs } = await import('./mihomoApi')

    await startMihomoLogs()
    expect(h.sockets).toHaveLength(1)
    const firstSocket = h.sockets[0]
    firstSocket.open()

    h.getControledMihomoConfig.mockResolvedValue({ 'log-level': 'error' })
    await startMihomoLogs()
    expect(h.sockets).toHaveLength(1)
    expect(firstSocket.closedCount).toBe(0)

    firstSocket.emitFrame({ type: 'warning', payload: 'suppressed warning' })
    firstSocket.emitFrame({ type: 'error', payload: 'forwarded error' })
    expect(h.rendererLogs).toEqual([{ type: 'error', payload: 'forwarded error' }])

    h.getControledMihomoConfig.mockResolvedValue({ 'log-level': 'debug' })
    await startMihomoLogs()
    expect(h.sockets).toHaveLength(2)
    expect(firstSocket.closedCount).toBe(1)
    expect(h.sockets[1].url).toBe('ws://localhost/logs?level=debug')
  })

  it('does not leak an orphaned WebSocket when stopMihomoLogs runs during async config read', async () => {
    let resolveConfig!: (cfg: Partial<IMihomoConfig>) => void
    h.getControledMihomoConfig.mockReturnValue(
      new Promise<Partial<IMihomoConfig>>((resolve) => {
        resolveConfig = resolve
      })
    )

    const { startMihomoLogs, stopMihomoLogs } = await import('./mihomoApi')
    const startPromise = startMihomoLogs()
    stopMihomoLogs()
    resolveConfig({ 'log-level': 'info' })
    await startPromise

    expect(h.sockets).toHaveLength(0)
  })

  it('writes filtered fallback core logs reusing a single stream only when process output is unattached', async () => {
    h.getControledMihomoConfig.mockResolvedValue({ 'log-level': 'warning' })
    const { startMihomoLogs } = await import('./mihomoApi')
    await startMihomoLogs()
    h.sockets[0].open()

    // Attached process stream -> no duplicate fallback file writes
    setProcessCoreLogAttached(true)
    h.sockets[0].emitFrame({ type: 'error', payload: 'already written by stdout' })
    expect(h.fallbackWrites).toHaveLength(0)

    // Unattached (e.g. attached detached core without stdout) -> writes filtered frames reusing 1 stream
    setProcessCoreLogAttached(false)
    h.sockets[0].emitFrame({ type: 'info', payload: 'filtered out by warning' })
    h.sockets[0].emitFrame({ type: 'warning', payload: 'warn-1' })
    h.sockets[0].emitFrame({ type: 'error', payload: 'err-2' })

    expect(h.fallbackWrites).toHaveLength(2)
    expect(h.fallbackStreamCreations).toBe(1)
    expect(h.fallbackWrites[0]).toContain('level=warning msg="warn-1"')
    expect(h.fallbackWrites[1]).toContain('level=error msg="err-2"')
  })

  it('clears Tailscale auth notifications on mihomoHotReloadConfig only after PUT /configs succeeds', async () => {
    const { mihomoHotReloadConfig } = await import('./mihomoApi')

    h.axiosPut.mockRejectedValueOnce(new Error('reload rejected'))
    await expect(mihomoHotReloadConfig()).rejects.toThrow('reload rejected')
    expect(h.clearTailscaleAuthNotifications).not.toHaveBeenCalled()

    await mihomoHotReloadConfig()
    expect(h.generateProfile).toHaveBeenLastCalledWith()
    expect(h.clearTailscaleAuthNotifications).toHaveBeenCalledTimes(1)
  })

  it('connects axios and WebSockets via unix, pipe, and tcp ControllerEndpoint and invalidates cache on endpoint/secret change', async () => {
    const { getAxios, startMihomoLogs } = await import('./mihomoApi')

    // 1. Unix socket endpoint
    h.controllerEndpoint = { type: 'unix', socketPath: '/run/clash-party/core-1000/mihomo-1.sock' }
    await getAxios()
    expect(h.axiosConfigs.at(-1)).toEqual(
      expect.objectContaining({
        baseURL: 'http://localhost',
        socketPath: '/run/clash-party/core-1000/mihomo-1.sock'
      })
    )
    await startMihomoLogs()
    expect(h.sockets).toHaveLength(1)
    expect(h.sockets[0].url).toBe('ws://localhost/logs?level=info')
    expect(h.sockets[0].options).toHaveProperty('createConnection')
    h.sockets[0].open()

    // 2. Pipe endpoint
    h.controllerEndpoint = {
      type: 'pipe',
      pipePath: '\\\\.\\pipe\\MihomoParty\\mihomo-user-99'
    }
    await getAxios()
    expect(h.axiosConfigs.at(-1)).toEqual(
      expect.objectContaining({
        baseURL: 'http://localhost',
        socketPath: '\\\\.\\pipe\\MihomoParty\\mihomo-user-99'
      })
    )
    await startMihomoLogs()
    expect(h.sockets).toHaveLength(2)
    expect(h.sockets[0].closedCount).toBe(1)

    // 3. TCP endpoint with Bearer secret + secret rotation cache invalidation
    h.controllerEndpoint = {
      type: 'tcp',
      host: '127.0.0.1',
      port: 19090,
      secret: 'secret-1'
    }
    const tcpIns1 = await getAxios()
    expect(h.axiosConfigs.at(-1)).toEqual(
      expect.objectContaining({
        baseURL: 'http://127.0.0.1:19090',
        headers: { Authorization: 'Bearer secret-1' }
      })
    )
    await startMihomoLogs()
    expect(h.sockets).toHaveLength(3)
    expect(h.sockets[2].url).toBe('ws://127.0.0.1:19090/logs?level=info')
    expect(h.sockets[2].options).toEqual({
      headers: { Authorization: 'Bearer secret-1' }
    })

    h.controllerEndpoint = {
      type: 'tcp',
      host: '127.0.0.1',
      port: 19090,
      secret: 'secret-2'
    }
    const tcpIns2 = await getAxios()
    expect(tcpIns2).not.toBe(tcpIns1)
    expect(h.axiosConfigs.at(-1)).toEqual(
      expect.objectContaining({
        baseURL: 'http://127.0.0.1:19090',
        headers: { Authorization: 'Bearer secret-2' }
      })
    )
  })

  it('restarts core instead of hot-patching /configs when enabling TUN requires newly granted privileges', async () => {
    const { patchMihomoConfig } = await import('./mihomoApi')

    h.needsCoreRestartForTun.mockResolvedValueOnce(true)
    await patchMihomoConfig({ tun: { enable: true }, dns: { enable: true } })
    expect(h.restartCore).toHaveBeenCalledTimes(1)
    expect(h.axiosPatch).not.toHaveBeenCalled()

    h.restartCore.mockClear()
    h.needsCoreRestartForTun.mockResolvedValueOnce(false)
    await patchMihomoConfig({ tun: { enable: true }, dns: { enable: true } })
    expect(h.restartCore).not.toHaveBeenCalled()
    expect(h.axiosPatch).toHaveBeenCalledWith('/configs', {
      tun: { enable: true },
      dns: { enable: true }
    })
  })
})
