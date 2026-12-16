import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  MainWindowHealthProbeDocument,
  MainWindowHealthProbeIpc,
  MainWindowHealthProbeWindow,
  MainWindowHealthReport
} from './index'

type MockIpcListener = (_event: unknown, ...args: unknown[]) => void

interface ExposedSafeIpcRenderer {
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>
  send: (channel: string, ...args: unknown[]) => void
  on: (channel: string, listener: MockIpcListener) => () => void
  removeListener: (channel: string, listener: MockIpcListener) => void
  removeAllListeners: (channel: string) => void
}

interface ExposedElectronAPI {
  ipcRenderer: ExposedSafeIpcRenderer
  process: {
    platform: NodeJS.Platform
  }
}

interface ExposedCustomAPI {
  webUtils: unknown
}

const h = vi.hoisted(() => {
  const listeners = new Map<string, Set<MockIpcListener>>()
  const exposed = new Map<string, unknown>()

  const exposeInMainWorld = vi.fn()
  const invoke = vi.fn()
  const send = vi.fn()
  const on = vi.fn()
  const removeListener = vi.fn()
  const removeAllListeners = vi.fn()
  const getPathForFile = vi.fn()

  const reset = (): void => {
    listeners.clear()
    exposed.clear()

    exposeInMainWorld.mockReset().mockImplementation((apiKey: string, apiValue: unknown): void => {
      exposed.set(apiKey, apiValue)
    })

    invoke.mockReset().mockImplementation((_channel: string, ..._args: unknown[]) => {
      return Promise.resolve('mock-invoke-result')
    })

    send.mockReset()

    on.mockReset().mockImplementation((channel: string, listener: MockIpcListener): void => {
      let channelListeners = listeners.get(channel)
      if (!channelListeners) {
        channelListeners = new Set()
        listeners.set(channel, channelListeners)
      }
      channelListeners.add(listener)
    })

    removeListener
      .mockReset()
      .mockImplementation((channel: string, listener: MockIpcListener): void => {
        const channelListeners = listeners.get(channel)
        if (channelListeners) {
          channelListeners.delete(listener)
          if (channelListeners.size === 0) {
            listeners.delete(channel)
          }
        }
      })

    removeAllListeners.mockReset().mockImplementation((channel: string): void => {
      listeners.delete(channel)
    })

    getPathForFile.mockReset().mockImplementation(() => '/mock/path')
  }

  const emitFromMain = (channel: string, payload?: unknown): void => {
    const channelListeners = listeners.get(channel)
    if (!channelListeners) return
    for (const listener of Array.from(channelListeners)) {
      if (channelListeners.has(listener)) {
        listener({}, payload)
      }
    }
  }

  reset()

  return {
    listeners,
    exposed,
    contextBridge: { exposeInMainWorld },
    ipcRenderer: {
      invoke,
      send,
      on,
      removeListener,
      removeAllListeners
    },
    webUtils: { getPathForFile },
    emitFromMain,
    reset
  }
})

vi.mock('electron', () => ({
  contextBridge: h.contextBridge,
  ipcRenderer: h.ipcRenderer,
  webUtils: h.webUtils
}))

const originalContextIsolatedDescriptor = Object.getOwnPropertyDescriptor(
  process,
  'contextIsolated'
)

function createProbeDomHarness(options?: {
  visibilityState?: 'visible' | 'hidden'
  rootChildCount?: number | null
}) {
  let currentVisibility: 'visible' | 'hidden' = options?.visibilityState ?? 'visible'
  let rootChildCount: number | null =
    options?.rootChildCount === undefined ? 1 : options.rootChildCount
  let nextRafId = 1
  const rafCallbacks = new Map<number, () => void>()
  const visibilityListeners = new Set<() => void>()

  const requestAnimationFrameMock = vi.fn((callback: () => void): number => {
    const id = nextRafId
    nextRafId += 1
    rafCallbacks.set(id, callback)
    return id
  })

  const cancelAnimationFrameMock = vi.fn((handle: number): void => {
    rafCallbacks.delete(handle)
  })

  const addEventListenerMock = vi.fn((type: 'visibilitychange', listener: () => void): void => {
    if (type === 'visibilitychange') {
      visibilityListeners.add(listener)
    }
  })

  const removeEventListenerMock = vi.fn((type: 'visibilitychange', listener: () => void): void => {
    if (type === 'visibilitychange') {
      visibilityListeners.delete(listener)
    }
  })

  const fakeWindow: MainWindowHealthProbeWindow = {
    requestAnimationFrame: requestAnimationFrameMock,
    cancelAnimationFrame: cancelAnimationFrameMock
  }

  const fakeDocument: MainWindowHealthProbeDocument = {
    get visibilityState(): string {
      return currentVisibility
    },
    get hidden(): boolean {
      return currentVisibility === 'hidden'
    },
    getElementById: (elementId: string) => {
      if (elementId !== 'root' || rootChildCount === null) {
        return null
      }
      return { childElementCount: rootChildCount }
    },
    addEventListener: addEventListenerMock,
    removeEventListener: removeEventListenerMock
  }

  return {
    window: fakeWindow,
    document: fakeDocument,
    requestAnimationFrameMock,
    cancelAnimationFrameMock,
    addEventListenerMock,
    removeEventListenerMock,
    setRootChildCount: (count: number | null): void => {
      rootChildCount = count
    },
    setVisibility: (state: 'visible' | 'hidden', emitEvent = true): void => {
      currentVisibility = state
      if (emitEvent) {
        for (const listener of Array.from(visibilityListeners)) {
          if (visibilityListeners.has(listener)) {
            listener()
          }
        }
      }
    },
    flushNextAnimationFrame: (): number => {
      const entries = Array.from(rafCallbacks.entries())
      let executed = 0
      for (const [id, callback] of entries) {
        if (!rafCallbacks.has(id)) {
          continue
        }
        rafCallbacks.delete(id)
        executed += 1
        callback()
      }
      return executed
    },
    pendingRafCount: (): number => rafCallbacks.size,
    visibilityListenerCount: (): number => visibilityListeners.size
  }
}

function getSentHealthReports(): MainWindowHealthReport[] {
  return h.ipcRenderer.send.mock.calls
    .filter((call) => call[0] === 'mainWindowHealthReport')
    .map((call) => call[1] as MainWindowHealthReport)
}

function getExposedElectronAPI(): ExposedElectronAPI {
  const api = h.exposed.get('electron')
  if (!api || typeof api !== 'object') {
    throw new Error('Expected contextBridge to expose electron API')
  }
  return api as ExposedElectronAPI
}

beforeEach(() => {
  vi.resetModules()
  vi.useFakeTimers()
  h.reset()
  Object.defineProperty(process, 'contextIsolated', {
    value: true,
    configurable: true
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  if (originalContextIsolatedDescriptor) {
    Object.defineProperty(process, 'contextIsolated', originalContextIsolatedDescriptor)
  } else {
    Reflect.deleteProperty(process, 'contextIsolated')
  }
})

describe('preload contextBridge security boundary', () => {
  it('blocks renderer scripts from invoking, sending, or listening on private health probe channels', async () => {
    await import('./index')

    expect(h.contextBridge.exposeInMainWorld).toHaveBeenCalledTimes(2)
    const exposedElectron = getExposedElectronAPI()
    const exposedCustomApi = h.exposed.get('api') as ExposedCustomAPI
    expect(exposedCustomApi.webUtils).toBe(h.webUtils)

    await expect(exposedElectron.ipcRenderer.invoke('mainWindowHealthProbe')).rejects.toThrow(
      'Invalid invoke channel: mainWindowHealthProbe'
    )
    await expect(exposedElectron.ipcRenderer.invoke('mainWindowHealthReport')).rejects.toThrow(
      'Invalid invoke channel: mainWindowHealthReport'
    )
    expect(h.ipcRenderer.invoke).not.toHaveBeenCalled()

    exposedElectron.ipcRenderer.send('mainWindowHealthProbe', { probeId: 1 })
    exposedElectron.ipcRenderer.send('mainWindowHealthReport', {
      probeId: 1,
      status: 'healthy',
      hasRootContent: true
    })
    expect(h.ipcRenderer.send).not.toHaveBeenCalled()

    const probeSpy = vi.fn()
    const reportSpy = vi.fn()
    const unsubProbe = exposedElectron.ipcRenderer.on('mainWindowHealthProbe', probeSpy)
    const unsubReport = exposedElectron.ipcRenderer.on('mainWindowHealthReport', reportSpy)
    expect(h.ipcRenderer.on).not.toHaveBeenCalled()

    unsubProbe()
    unsubReport()
    exposedElectron.ipcRenderer.removeListener('mainWindowHealthProbe', probeSpy)
    exposedElectron.ipcRenderer.removeListener('mainWindowHealthReport', reportSpy)
    exposedElectron.ipcRenderer.removeAllListeners('mainWindowHealthProbe')
    exposedElectron.ipcRenderer.removeAllListeners('mainWindowHealthReport')
    expect(h.ipcRenderer.removeListener).not.toHaveBeenCalled()
  })

  it('allows whitelisted channels as positive baseline control', async () => {
    await import('./index')
    const exposedElectron = getExposedElectronAPI()

    await expect(exposedElectron.ipcRenderer.invoke('getVersion')).resolves.toBe(
      'mock-invoke-result'
    )
    expect(h.ipcRenderer.invoke).toHaveBeenCalledWith('getVersion')

    const overlay = { height: 47, color: '#000000', symbolColor: '#ecedee' }
    await expect(exposedElectron.ipcRenderer.invoke('setTitleBarOverlay', overlay)).resolves.toBe(
      'mock-invoke-result'
    )
    expect(h.ipcRenderer.invoke).toHaveBeenCalledWith('setTitleBarOverlay', overlay)

    exposedElectron.ipcRenderer.send('rendererFirstContentReady')
    expect(h.ipcRenderer.send).toHaveBeenCalledWith('rendererFirstContentReady')

    const listener = vi.fn()
    const unsubscribe = exposedElectron.ipcRenderer.on('appConfigUpdated', listener)
    expect(h.ipcRenderer.on).toHaveBeenCalledWith('appConfigUpdated', listener)

    unsubscribe()
    expect(h.ipcRenderer.removeListener).toHaveBeenCalledWith('appConfigUpdated', listener)
  })

  it('allows the Linux application lookup through the renderer and preload bridge', async () => {
    await import('./index')
    const exposedElectron = getExposedElectronAPI()
    vi.stubGlobal('window', { electron: exposedElectron })
    const info = { name: 'Browser', icon: 'data:image/png;base64,aWNvbg==' }
    h.ipcRenderer.invoke.mockResolvedValue(info)
    const { getAppInfo } = await import('../renderer/src/utils/ipc')
    const metadata = { processPath: '/opt/browser' } as IMihomoConnectionDetail['metadata']
    await expect(getAppInfo(metadata)).resolves.toEqual(info)
    expect(h.ipcRenderer.invoke).toHaveBeenCalledWith('getAppInfo', metadata)
  })
})

describe('installMainWindowHealthProbe', () => {
  it('reports healthy only after two nested rAF frames when visible and #root has mounted children', async () => {
    const { installMainWindowHealthProbe } = await import('./index')
    const dom = createProbeDomHarness({ visibilityState: 'visible', rootChildCount: 2 })
    const dispose = installMainWindowHealthProbe({
      window: dom.window,
      document: dom.document
    })

    h.emitFromMain('mainWindowHealthProbe', { probeId: 101 })
    expect(getSentHealthReports()).toEqual([])
    expect(dom.pendingRafCount()).toBe(1)

    // Completing only the 1st rAF frame must NOT emit a report yet; it schedules the 2nd rAF.
    expect(dom.flushNextAnimationFrame()).toBe(1)
    expect(getSentHealthReports()).toEqual([])
    expect(dom.pendingRafCount()).toBe(1)

    // Completing the 2nd nested rAF frame confirms frame composition + mounted #root.
    expect(dom.flushNextAnimationFrame()).toBe(1)
    expect(getSentHealthReports()).toEqual([
      {
        probeId: 101,
        status: 'healthy',
        hasRootContent: true
      }
    ])
    expect(dom.visibilityListenerCount()).toBe(0)

    // Advancing past the 650ms stall timer must not emit any late report.
    vi.advanceTimersByTime(1000)
    expect(getSentHealthReports()).toHaveLength(1)

    dispose()
  })

  it('waits 250ms when #root is empty after two rAF frames and reports healthy if #root mounts in time', async () => {
    const { installMainWindowHealthProbe } = await import('./index')
    const dom = createProbeDomHarness({ visibilityState: 'visible', rootChildCount: 0 })
    const dispose = installMainWindowHealthProbe({
      window: dom.window,
      document: dom.document
    })

    h.emitFromMain('mainWindowHealthProbe', { probeId: 201 })
    dom.flushNextAnimationFrame()
    dom.flushNextAnimationFrame()

    expect(getSentHealthReports()).toEqual([])

    vi.advanceTimersByTime(249)
    expect(getSentHealthReports()).toEqual([])

    // React mounts children into #root just before the 250ms recheck fires.
    dom.setRootChildCount(1)
    vi.advanceTimersByTime(1)

    expect(getSentHealthReports()).toEqual([
      {
        probeId: 201,
        status: 'healthy',
        hasRootContent: true
      }
    ])
    expect(dom.visibilityListenerCount()).toBe(0)

    vi.advanceTimersByTime(1000)
    expect(getSentHealthReports()).toHaveLength(1)

    dispose()
  })

  it('reports empty-root after 250ms recheck when #root stays empty or missing', async () => {
    const { installMainWindowHealthProbe } = await import('./index')
    const dom = createProbeDomHarness({ visibilityState: 'visible', rootChildCount: 0 })
    const dispose = installMainWindowHealthProbe({
      window: dom.window,
      document: dom.document
    })

    h.emitFromMain('mainWindowHealthProbe', { probeId: 202 })
    dom.flushNextAnimationFrame()
    dom.flushNextAnimationFrame()
    expect(getSentHealthReports()).toEqual([])

    vi.advanceTimersByTime(250)
    expect(getSentHealthReports()).toEqual([
      {
        probeId: 202,
        status: 'empty-root',
        hasRootContent: false
      }
    ])

    // Also verify missing #root element (getElementById('root') === null).
    dom.setRootChildCount(null)
    h.emitFromMain('mainWindowHealthProbe', { probeId: 203 })
    dom.flushNextAnimationFrame()
    dom.flushNextAnimationFrame()
    vi.advanceTimersByTime(250)

    expect(getSentHealthReports()).toEqual([
      {
        probeId: 202,
        status: 'empty-root',
        hasRootContent: false
      },
      {
        probeId: 203,
        status: 'empty-root',
        hasRootContent: false
      }
    ])

    dispose()
  })

  it('reports raf-stalled after 650ms and cancels pending rAF handles when composition pipeline stalls', async () => {
    const { installMainWindowHealthProbe } = await import('./index')
    const dom = createProbeDomHarness({ visibilityState: 'visible', rootChildCount: 1 })
    const dispose = installMainWindowHealthProbe({
      window: dom.window,
      document: dom.document
    })

    // Stall before 1st rAF fires (#root already mounted -> hasRootContent: true).
    h.emitFromMain('mainWindowHealthProbe', { probeId: 301 })
    expect(dom.requestAnimationFrameMock).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(649)
    expect(getSentHealthReports()).toEqual([])
    expect(dom.cancelAnimationFrameMock).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(getSentHealthReports()).toEqual([
      {
        probeId: 301,
        status: 'raf-stalled',
        hasRootContent: true
      }
    ])
    expect(dom.cancelAnimationFrameMock).toHaveBeenCalledWith(1)
    expect(dom.pendingRafCount()).toBe(0)
    expect(dom.visibilityListenerCount()).toBe(0)

    // Stall after 1st rAF while waiting for 2nd rAF (#root empty -> hasRootContent: false).
    dom.setRootChildCount(0)
    h.emitFromMain('mainWindowHealthProbe', { probeId: 302 })
    dom.flushNextAnimationFrame()
    expect(dom.pendingRafCount()).toBe(1)

    vi.advanceTimersByTime(650)
    expect(getSentHealthReports()).toEqual([
      {
        probeId: 301,
        status: 'raf-stalled',
        hasRootContent: true
      },
      {
        probeId: 302,
        status: 'raf-stalled',
        hasRootContent: false
      }
    ])
    expect(dom.cancelAnimationFrameMock).toHaveBeenCalledWith(3)
    expect(dom.pendingRafCount()).toBe(0)
    expect(dom.visibilityListenerCount()).toBe(0)

    dispose()
  })

  it('short-circuits immediately with skipped-hidden when document is hidden at probe start', async () => {
    const { installMainWindowHealthProbe } = await import('./index')
    const dom = createProbeDomHarness({ visibilityState: 'hidden', rootChildCount: 1 })
    const dispose = installMainWindowHealthProbe({
      window: dom.window,
      document: dom.document
    })

    h.emitFromMain('mainWindowHealthProbe', { probeId: 401 })

    expect(getSentHealthReports()).toEqual([
      {
        probeId: 401,
        status: 'skipped-hidden',
        hasRootContent: true
      }
    ])
    expect(dom.requestAnimationFrameMock).not.toHaveBeenCalled()
    expect(dom.addEventListenerMock).not.toHaveBeenCalled()

    dispose()
  })

  it('aborts in-flight 2nd rAF or empty-root recheck on visibilitychange to hidden and reports skipped-hidden once', async () => {
    const { installMainWindowHealthProbe } = await import('./index')
    const dom = createProbeDomHarness({ visibilityState: 'visible', rootChildCount: 1 })
    const dispose = installMainWindowHealthProbe({
      window: dom.window,
      document: dom.document
    })

    // Case 1: Hidden mid-flight while waiting for 2nd rAF frame.
    h.emitFromMain('mainWindowHealthProbe', { probeId: 402 })
    dom.flushNextAnimationFrame()
    expect(dom.pendingRafCount()).toBe(1)

    dom.setVisibility('hidden', true)
    expect(dom.cancelAnimationFrameMock).toHaveBeenCalledWith(2)
    expect(dom.pendingRafCount()).toBe(0)
    expect(dom.visibilityListenerCount()).toBe(0)
    expect(getSentHealthReports()).toEqual([
      {
        probeId: 402,
        status: 'skipped-hidden',
        hasRootContent: true
      }
    ])

    // Original 650ms stall timer expiration must not send a duplicate report.
    vi.advanceTimersByTime(1000)
    dom.flushNextAnimationFrame()
    expect(getSentHealthReports()).toHaveLength(1)

    // Case 2: Hidden mid-flight while waiting for 250ms empty-root recheck timer.
    dom.setVisibility('visible', false)
    dom.setRootChildCount(0)
    h.emitFromMain('mainWindowHealthProbe', { probeId: 403 })
    dom.flushNextAnimationFrame()
    dom.flushNextAnimationFrame()
    expect(getSentHealthReports()).toHaveLength(1)

    vi.advanceTimersByTime(100)
    dom.setVisibility('hidden', true)

    expect(dom.visibilityListenerCount()).toBe(0)
    expect(getSentHealthReports()).toEqual([
      {
        probeId: 402,
        status: 'skipped-hidden',
        hasRootContent: true
      },
      {
        probeId: 403,
        status: 'skipped-hidden',
        hasRootContent: false
      }
    ])

    // Original 250ms recheck timer expiration must not send a duplicate report.
    vi.advanceTimersByTime(1000)
    expect(getSentHealthReports()).toHaveLength(2)

    dispose()
  })

  it('supersedes an unfinished probe when a newer probeId arrives, cleaning up rAF, timers, and visibility listener', async () => {
    const { installMainWindowHealthProbe } = await import('./index')
    const dom = createProbeDomHarness({ visibilityState: 'visible', rootChildCount: 0 })
    const dispose = installMainWindowHealthProbe({
      window: dom.window,
      document: dom.document
    })

    // Start probeId=1 and advance through Frame 1 so Frame 2 + 650ms stall timer are active.
    h.emitFromMain('mainWindowHealthProbe', { probeId: 1 })
    dom.flushNextAnimationFrame()
    expect(dom.pendingRafCount()).toBe(1)
    expect(dom.visibilityListenerCount()).toBe(1)

    vi.advanceTimersByTime(200)
    dom.setRootChildCount(1)

    // Supersede probeId=1 with probeId=2 before probeId=1 completes.
    h.emitFromMain('mainWindowHealthProbe', { probeId: 2 })
    expect(dom.cancelAnimationFrameMock).toHaveBeenCalledWith(2)
    expect(dom.removeEventListenerMock).toHaveBeenCalledTimes(1)
    expect(getSentHealthReports()).toEqual([])
    expect(dom.pendingRafCount()).toBe(1)
    expect(dom.visibilityListenerCount()).toBe(1)

    // Complete probeId=2 across two frames and advance past probeId=1's old stall timeout.
    dom.flushNextAnimationFrame()
    dom.flushNextAnimationFrame()
    vi.advanceTimersByTime(1000)

    expect(getSentHealthReports()).toEqual([
      {
        probeId: 2,
        status: 'healthy',
        hasRootContent: true
      }
    ])
    expect(dom.visibilityListenerCount()).toBe(0)

    // Also supersede a probe waiting in the 250ms empty-root recheck phase.
    dom.setRootChildCount(0)
    h.emitFromMain('mainWindowHealthProbe', { probeId: 10 })
    dom.flushNextAnimationFrame()
    dom.flushNextAnimationFrame()
    vi.advanceTimersByTime(120)

    h.emitFromMain('mainWindowHealthProbe', { probeId: 11 })
    dom.flushNextAnimationFrame()
    dom.flushNextAnimationFrame()
    vi.advanceTimersByTime(500)

    expect(getSentHealthReports()).toEqual([
      {
        probeId: 2,
        status: 'healthy',
        hasRootContent: true
      },
      {
        probeId: 11,
        status: 'empty-root',
        hasRootContent: false
      }
    ])

    dispose()
  })

  it('cleans up active probe state and unbinds ipcRenderer listener on dispose()', async () => {
    const { installMainWindowHealthProbe } = await import('./index')
    const dom = createProbeDomHarness({ visibilityState: 'visible', rootChildCount: 1 })
    const dispose = installMainWindowHealthProbe({
      window: dom.window,
      document: dom.document
    })

    expect(h.listeners.get('mainWindowHealthProbe')?.size).toBe(1)

    // Ignore malformed payloads without disrupting valid probes.
    h.emitFromMain('mainWindowHealthProbe', null)
    h.emitFromMain('mainWindowHealthProbe', {})
    h.emitFromMain('mainWindowHealthProbe', { probeId: Number.NaN })
    h.emitFromMain('mainWindowHealthProbe', { probeId: 'invalid' })
    expect(dom.requestAnimationFrameMock).not.toHaveBeenCalled()

    // Start a valid probe and dispose mid-flight.
    h.emitFromMain('mainWindowHealthProbe', { probeId: 501 })
    dom.flushNextAnimationFrame()
    expect(dom.pendingRafCount()).toBe(1)
    expect(dom.visibilityListenerCount()).toBe(1)

    dispose()

    expect(dom.cancelAnimationFrameMock).toHaveBeenCalledWith(2)
    expect(dom.pendingRafCount()).toBe(0)
    expect(dom.visibilityListenerCount()).toBe(0)
    expect(h.ipcRenderer.removeListener).toHaveBeenCalledTimes(1)
    expect(h.listeners.has('mainWindowHealthProbe')).toBe(false)

    // Timers and future probe events after dispose must produce zero activity.
    vi.advanceTimersByTime(1000)
    h.emitFromMain('mainWindowHealthProbe', { probeId: 502 })
    expect(getSentHealthReports()).toEqual([])

    // Also verify ipc.off fallback when removeListener is not provided.
    const offMock = vi.fn()
    const customIpc: MainWindowHealthProbeIpc = {
      on: vi.fn(),
      off: offMock,
      send: vi.fn()
    }
    const disposeCustom = installMainWindowHealthProbe({
      ipcRenderer: customIpc,
      window: dom.window,
      document: dom.document
    })
    disposeCustom()
    expect(offMock).toHaveBeenCalledTimes(1)
  })
})
