import { EventEmitter } from 'events'
import type {
  BrowserWindow,
  BrowserWindowConstructorOptions,
  Details,
  Display,
  Rectangle
} from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import {
  applyMainWindowTitleBarOverlay,
  clampSize,
  closeMainWindow,
  createWindow,
  ensureVisibleOnScreen,
  getMainWindowRecoveryState,
  mainWindow,
  markInitialRendererReady,
  reconcileWindowBounds,
  registerSystemWindowMonitors,
  resetMainWindowRuntimeForTests,
  scheduleWindowHealthProbe,
  showMainWindow,
  triggerMainWindow,
  type WindowHealthReportStatus
} from './window'

interface MockWebContentsInstance extends EventEmitter {
  destroyed: boolean
  crashed: boolean
  loadingMainFrame: boolean
  send: Mock<(channel: string, ...args: unknown[]) => void>
  reload: Mock<() => void>
  invalidate: Mock<() => void>
  openDevTools: Mock<() => void>
  setWindowOpenHandler: Mock<(handler: unknown) => void>
  isDestroyed: Mock<() => boolean>
  isCrashed: Mock<() => boolean>
  isLoadingMainFrame: Mock<() => boolean>
}

interface MockBrowserWindowInstance extends EventEmitter {
  options: BrowserWindowConstructorOptions
  webContents: MockWebContentsInstance
  destroyed: boolean
  visible: boolean
  maximized: boolean
  minimized: boolean
  fullScreen: boolean
  contentBounds: Rectangle
  isDestroyed: Mock<() => boolean>
  isVisible: Mock<() => boolean>
  isMaximized: Mock<() => boolean>
  isMinimized: Mock<() => boolean>
  isFullScreen: Mock<() => boolean>
  getContentBounds: Mock<() => Rectangle>
  setContentSize: Mock<(width: number, height: number) => void>
  setContentBounds: Mock<(bounds: Rectangle) => void>
  center: Mock<() => void>
  setTitleBarOverlay: Mock<(overlay: Electron.TitleBarOverlayOptions) => void>
  setBackgroundColor: Mock<(color: string) => void>
  show: Mock<() => void>
  hide: Mock<() => void>
  focusOnWebView: Mock<() => void>
  maximize: Mock<() => void>
  unmaximize: Mock<() => void>
  minimize: Mock<() => void>
  restore: Mock<() => void>
  close: Mock<() => void>
  destroy: Mock<() => void>
  loadFile: Mock<(filePath: string) => Promise<void>>
  loadURL: Mock<(url: string) => Promise<void>>
}

interface ScreenEmitter extends EventEmitter {
  getAllDisplays: Mock<() => Display[]>
  getPrimaryDisplay: Mock<() => Display | undefined>
}

interface NativeThemeEmitter extends EventEmitter {
  shouldUseDarkColors: boolean
  themeSource: 'system' | 'light' | 'dark'
}

const h = vi.hoisted(() => ({
  app: null as unknown as EventEmitter,
  powerMonitor: null as unknown as EventEmitter,
  screen: null as unknown as ScreenEmitter,
  nativeTheme: null as unknown as NativeThemeEmitter,
  setApplicationMenu: vi.fn(),
  openExternal: vi.fn(async () => {}),
  windows: [] as MockBrowserWindowInstance[],
  isDev: false,
  savedStateJson: null as string | null,
  readFileSync: vi.fn((): string => {
    if (h.savedStateJson === null) {
      const err = new Error('ENOENT: no such file or directory')
      throw err
    }
    return h.savedStateJson
  }),
  atomicWriteFileSync: vi.fn((_filePath: string, data: string) => {
    h.savedStateJson = data
  }),
  getAppConfig: vi.fn(),
  quitWithoutCore: vi.fn(async () => {}),
  hideDockIcon: vi.fn(),
  showDockIcon: vi.fn(),
  loggerInfo: vi.fn(async (..._args: unknown[]) => {}),
  loggerWarn: vi.fn(async (..._args: unknown[]) => {}),
  loggerError: vi.fn(async (..._args: unknown[]) => {})
}))

vi.mock('fs', () => ({
  readFileSync: () => h.readFileSync()
}))

vi.mock('electron', async () => {
  const { EventEmitter: NodeEventEmitter } = await import('events')

  h.app = new NodeEventEmitter()
  h.powerMonitor = new NodeEventEmitter()
  h.screen = Object.assign(new NodeEventEmitter(), {
    getAllDisplays: vi.fn(() => []),
    getPrimaryDisplay: vi.fn(() => undefined)
  })
  h.nativeTheme = Object.assign(new NodeEventEmitter(), {
    shouldUseDarkColors: false,
    themeSource: 'system' as const
  })

  class MockWebContents extends NodeEventEmitter implements MockWebContentsInstance {
    destroyed = false
    crashed = false
    loadingMainFrame = false
    send = vi.fn()
    reload = vi.fn()
    invalidate = vi.fn()
    openDevTools = vi.fn()
    setWindowOpenHandler = vi.fn()
    isDestroyed = vi.fn(() => this.destroyed)
    isCrashed = vi.fn(() => this.crashed)
    isLoadingMainFrame = vi.fn(() => this.loadingMainFrame)
  }

  class MockBrowserWindow extends NodeEventEmitter implements MockBrowserWindowInstance {
    options: BrowserWindowConstructorOptions
    webContents = new MockWebContents()
    destroyed = false
    visible: boolean
    maximized = false
    minimized = false
    fullScreen = false
    contentBounds: Rectangle

    constructor(options: BrowserWindowConstructorOptions) {
      super()
      this.options = options
      this.visible = Boolean(options.show)
      this.contentBounds = {
        x: options.x ?? 100,
        y: options.y ?? 100,
        width: options.width ?? 800,
        height: options.height ?? 600
      }
      h.windows.push(this)
    }

    isDestroyed = vi.fn(() => this.destroyed)
    isVisible = vi.fn(() => !this.destroyed && this.visible)
    isMaximized = vi.fn(() => this.maximized)
    isMinimized = vi.fn(() => this.minimized)
    isFullScreen = vi.fn(() => this.fullScreen)
    getContentBounds = vi.fn(() => ({ ...this.contentBounds }))
    setContentSize = vi.fn((width: number, height: number) => {
      this.contentBounds.width = width
      this.contentBounds.height = height
    })
    setContentBounds = vi.fn((bounds: Rectangle) => {
      this.contentBounds = { ...bounds }
    })
    center = vi.fn()
    setTitleBarOverlay = vi.fn()
    setBackgroundColor = vi.fn()
    show = vi.fn(() => {
      if (this.destroyed) return
      this.visible = true
      this.emit('show')
    })
    hide = vi.fn(() => {
      if (this.destroyed) return
      this.visible = false
      this.minimized = false
      this.emit('hide')
    })
    focusOnWebView = vi.fn()
    maximize = vi.fn(() => {
      if (this.destroyed) return
      this.maximized = true
      this.emit('maximize')
    })
    unmaximize = vi.fn(() => {
      if (this.destroyed) return
      this.maximized = false
      this.emit('unmaximize')
    })
    minimize = vi.fn(() => {
      if (this.destroyed) return
      this.minimized = true
      this.emit('minimize')
    })
    restore = vi.fn(() => {
      if (this.destroyed) return
      this.minimized = false
      this.emit('restore')
    })
    close = vi.fn(() => {
      if (this.destroyed) return
      let defaultPrevented = false
      const event = {
        preventDefault: () => {
          defaultPrevented = true
        }
      }
      this.emit('close', event)
      if (!defaultPrevented) {
        this.destroy()
      }
    })
    destroy = vi.fn(() => {
      if (this.destroyed) return
      this.destroyed = true
      this.visible = false
      this.webContents.destroyed = true
      this.emit('closed')
    })
    loadFile = vi.fn(async () => undefined)
    loadURL = vi.fn(async () => undefined)
  }

  return {
    app: h.app,
    BrowserWindow: MockBrowserWindow,
    Menu: { setApplicationMenu: h.setApplicationMenu },
    nativeTheme: h.nativeTheme,
    powerMonitor: h.powerMonitor,
    screen: h.screen,
    shell: { openExternal: h.openExternal }
  }
})

vi.mock('@electron-toolkit/utils', () => ({
  is: {
    get dev(): boolean {
      return h.isDev
    }
  }
}))

vi.mock('../../resources/icon.png?asset', () => ({ default: 'icon.png' }))
vi.mock('./config', () => ({ getAppConfig: () => h.getAppConfig() }))
vi.mock('./core/manager', () => ({ quitWithoutCore: () => h.quitWithoutCore() }))
vi.mock('./resolve/tray', () => ({
  hideDockIcon: () => h.hideDockIcon(),
  showDockIcon: () => h.showDockIcon()
}))
vi.mock('./utils/dirs', () => ({ dataDir: () => '/mock-data-dir' }))
vi.mock('./utils/logger', () => ({
  mainWindowLogger: {
    info: (...args: unknown[]) => h.loggerInfo(...args),
    warn: (...args: unknown[]) => h.loggerWarn(...args),
    error: (...args: unknown[]) => h.loggerError(...args)
  }
}))
vi.mock('./utils/safeFile', () => ({
  atomicWriteFileSync: (filePath: string, data: string) => h.atomicWriteFileSync(filePath, data)
}))

function createDisplay(workArea: Rectangle, overrides: Partial<Display> = {}): Display {
  const bounds = overrides.bounds ?? { ...workArea }
  return {
    accelerometerSupport: 'unavailable',
    bounds,
    colorDepth: 24,
    colorSpace: '{primaries:BT709, transfer:SRGB, matrix:RGB, range:FULL}',
    depthPerComponent: 8,
    detected: true,
    displayFrequency: 60,
    id: overrides.id ?? 1,
    internal: false,
    label: 'Mock Display',
    maximumCursorSize: { width: 64, height: 64 },
    monochrome: false,
    nativeOrigin: { x: bounds.x, y: bounds.y },
    rotation: 0,
    scaleFactor: 1,
    size: { width: bounds.width, height: bounds.height },
    touchSupport: 'unavailable',
    workArea,
    workAreaSize: { width: workArea.width, height: workArea.height },
    ...overrides
  }
}

const primaryFhdDisplay = createDisplay(
  { x: 0, y: 0, width: 1920, height: 1040 },
  { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }
)

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve()
  }
}

function getLatestWindow(): MockBrowserWindowInstance {
  const win = h.windows.at(-1)
  if (!win) {
    throw new Error('Expected at least one MockBrowserWindow instance')
  }
  return win
}

function getActiveMainWindow(): BrowserWindow {
  if (!mainWindow) {
    throw new Error('Expected exported mainWindow to be non-null')
  }
  return mainWindow
}

function emitFirstContentReady(win: MockBrowserWindowInstance): void {
  win.webContents.emit('ipc-message', {}, 'rendererFirstContentReady')
}

function emitHealthReport(
  win: MockBrowserWindowInstance,
  probeId: number,
  status: WindowHealthReportStatus,
  hasRootContent = true
): void {
  win.webContents.emit('ipc-message', {}, 'mainWindowHealthReport', {
    probeId,
    status,
    hasRootContent
  })
}

async function createReadyVisibleWindow(): Promise<MockBrowserWindowInstance> {
  const createPromise = createWindow()
  await flushMicrotasks()
  const win = getLatestWindow()
  emitFirstContentReady(win)
  await createPromise
  await flushMicrotasks()

  const { activeProbeId } = getMainWindowRecoveryState()
  if (activeProbeId !== null) {
    emitHealthReport(win, activeProbeId, 'healthy', true)
  }
  return win
}

const originalPlatform = process.platform

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
}

beforeEach(() => {
  vi.useFakeTimers()
  resetMainWindowRuntimeForTests()
  h.windows.length = 0
  h.isDev = false
  h.savedStateJson = null
  h.app?.removeAllListeners()
  h.powerMonitor?.removeAllListeners()
  h.screen?.removeAllListeners()
  h.nativeTheme?.removeAllListeners()
  if (h.nativeTheme) {
    h.nativeTheme.shouldUseDarkColors = false
    h.nativeTheme.themeSource = 'system'
  }
  vi.clearAllMocks()
  h.screen?.getAllDisplays.mockReturnValue([primaryFhdDisplay])
  h.screen?.getPrimaryDisplay.mockReturnValue(primaryFhdDisplay)
  h.getAppConfig.mockResolvedValue({
    useWindowFrame: false,
    silentStart: false,
    autoQuitWithoutCore: false,
    triggerMainWindowBehavior: 'toggle',
    appTheme: 'light'
  })
})

afterEach(() => {
  resetMainWindowRuntimeForTests()
  h.app?.removeAllListeners()
  h.powerMonitor?.removeAllListeners()
  h.screen?.removeAllListeners()
  h.nativeTheme?.removeAllListeners()
  setPlatform(originalPlatform)
  vi.useRealTimers()
})

describe('ensureVisibleOnScreen & clampSize', () => {
  it('keeps 0px coordinate and size drift when fully inside primary or negative-coord secondary workArea with draggable 47px title bar', () => {
    const secondaryNegativeDisplay = createDisplay(
      { x: -1920, y: -240, width: 1920, height: 1040 },
      { id: 2, bounds: { x: -1920, y: -240, width: 1920, height: 1080 } }
    )
    const displays = [primaryFhdDisplay, secondaryNegativeDisplay]

    const primaryState = { width: 1024, height: 720, x: 220, y: 140, isMaximized: false }
    expect(ensureVisibleOnScreen(primaryState, displays, primaryFhdDisplay)).toEqual(primaryState)

    const secondaryState = { width: 960, height: 680, x: -1600, y: -180, isMaximized: false }
    expect(ensureVisibleOnScreen(secondaryState, displays, primaryFhdDisplay)).toEqual(
      secondaryState
    )

    // 顶部轻微越界 12px 时仍保有 35px (>= 32px) 可拖拽高度，不产生强拉漂移
    const slightTopShift = { width: 900, height: 640, x: 180, y: -12, isMaximized: false }
    expect(ensureVisibleOnScreen(slightTopShift, [primaryFhdDisplay], primaryFhdDisplay)).toEqual(
      slightTopShift
    )
  })

  it('drops x/y to fall back to primary center while preserving isMaximized when off-screen or overlap < 120x80', () => {
    // 副屏拔除后原坐标完全脱屏
    const detachedState = { width: 1100, height: 760, x: 2560, y: 120, isMaximized: true }
    expect(ensureVisibleOnScreen(detachedState, [primaryFhdDisplay], primaryFhdDisplay)).toEqual({
      width: 1100,
      height: 760,
      isMaximized: true
    })

    // 水平交集仅 100px (< 120px)
    const insufficientOverlapX = { width: 1000, height: 700, x: 1820, y: 100, isMaximized: true }
    expect(
      ensureVisibleOnScreen(insufficientOverlapX, [primaryFhdDisplay], primaryFhdDisplay)
    ).toEqual({
      width: 1000,
      height: 700,
      isMaximized: true
    })

    // 垂直交集仅 70px (< 80px)
    const insufficientOverlapY = { width: 1000, height: 700, x: 200, y: 970, isMaximized: false }
    expect(
      ensureVisibleOnScreen(insufficientOverlapY, [primaryFhdDisplay], primaryFhdDisplay)
    ).toEqual({
      width: 1000,
      height: 700,
      isMaximized: false
    })
  })

  it('resets to center or pulls back into workArea when top 47px title bar slides above screen or below taskbar (< 32px interactive height)', async () => {
    // 窗口主体交集充足 (665px >= 80px)，但顶部 47px 标题栏滑出屏幕上方 (47 - 25 = 22px < 32px) -> 重置居中
    const slidAboveTop = { width: 1000, height: 700, x: 300, y: -25, isMaximized: false }
    expect(ensureVisibleOnScreen(slidAboveTop, [primaryFhdDisplay], primaryFhdDisplay)).toEqual({
      width: 1000,
      height: 700,
      isMaximized: false
    })

    // 顶部标题栏压入底部任务栏下方 (1040 - 1015 = 25px < 32px) -> 重置居中
    const buriedUnderTaskbar = { width: 1000, height: 700, x: 300, y: 1015, isMaximized: true }
    expect(
      ensureVisibleOnScreen(buriedUnderTaskbar, [primaryFhdDisplay], primaryFhdDisplay)
    ).toEqual({
      width: 1000,
      height: 700,
      isMaximized: true
    })

    // 尺寸收缩同时顶部略偏出 workArea 上沿 (-10px, 仍 >= 32px 可拖拽) -> 拉回有效 workArea 内
    const shrunkNearTopEdge = { width: 1600, height: 1200, x: 500, y: -10, isMaximized: false }
    expect(
      ensureVisibleOnScreen(shrunkNearTopEdge, [primaryFhdDisplay], primaryFhdDisplay)
    ).toEqual({
      width: 1600,
      height: 1040,
      x: 320,
      y: 0,
      isMaximized: false
    })

    // reconcileWindowBounds 在脱屏时执行 setContentSize + center()，在需要拉回时执行 setContentBounds
    const win = await createReadyVisibleWindow()
    const activeWin = getActiveMainWindow()
    win.contentBounds = { x: 300, y: -25, width: 1000, height: 700 }
    reconcileWindowBounds(activeWin)
    expect(win.setContentSize).toHaveBeenCalledWith(1000, 700)
    expect(win.center).toHaveBeenCalledTimes(1)

    win.setContentBounds.mockClear()
    win.contentBounds = { x: 500, y: -10, width: 1600, height: 1200 }
    reconcileWindowBounds(activeWin)
    expect(win.setContentBounds).toHaveBeenCalledWith({
      x: 320,
      y: 0,
      width: 1600,
      height: 1040
    })
  })

  it('clamps oversized 4K state safely into low-res remote desktop workAreas including tiny (< 800x600) displays', () => {
    const laptopDisplay = createDisplay({ x: 0, y: 0, width: 1366, height: 728 })
    const large4kState = { width: 2800, height: 1800, x: 420, y: 260, isMaximized: false }
    expect(ensureVisibleOnScreen(large4kState, [laptopDisplay], laptopDisplay)).toEqual({
      width: 1366,
      height: 728,
      x: 0,
      y: 0,
      isMaximized: false
    })

    // 小于最小窗口尺寸 800x600 的极小远程桌面 workArea (640x480)
    const tinyRemoteDisplay = createDisplay({ x: 0, y: 0, width: 640, height: 480 })
    expect(clampSize(2800, 800, 640)).toBe(640)
    expect(clampSize(320, 800, 640)).toBe(640)
    expect(clampSize(500, 800, 0)).toBe(800)

    const clampedTiny = ensureVisibleOnScreen(
      { width: 1400, height: 900, x: 120, y: 80, isMaximized: false },
      [tinyRemoteDisplay],
      tinyRemoteDisplay
    )
    expect(clampedTiny).toEqual({
      width: 640,
      height: 480,
      x: 0,
      y: 0,
      isMaximized: false
    })
    expect(clampedTiny.width).toBeLessThanOrEqual(tinyRemoteDisplay.workArea.width)
    expect(clampedTiny.height).toBeLessThanOrEqual(tinyRemoteDisplay.workArea.height)
  })
})

describe('window creation concurrency, silent maximize & taskbar minimize restore', () => {
  it('waits for rendererFirstContentReady instead of showing a blank window when showMainWindow() races with createWindow()', async () => {
    h.getAppConfig.mockResolvedValue({ silentStart: true, useWindowFrame: false })

    const createPromise = createWindow()
    await flushMicrotasks()
    const win = getLatestWindow()
    expect(win.show).not.toHaveBeenCalled()

    // 建窗尚未收到首屏就绪信号时并发请求展示
    showMainWindow()
    await flushMicrotasks()

    // 绝不绕过 createWindowPromise 提前 show 白窗
    expect(win.show).not.toHaveBeenCalled()
    expect(win.isVisible()).toBe(false)
    expect(getMainWindowRecoveryState().showRequested).toBe(true)

    // 首屏就绪信号到达后才统一调用 show()
    emitFirstContentReady(win)
    await createPromise
    await flushMicrotasks()

    expect(win.show).toHaveBeenCalledTimes(1)
    expect(win.isVisible()).toBe(true)
    expect(getMainWindowRecoveryState().showRequested).toBe(false)
  })

  it('stays hidden after rendererFirstContentReady if closeMainWindow() was called before initial content became ready', async () => {
    h.getAppConfig.mockResolvedValue({ silentStart: true, useWindowFrame: false })

    const createPromise = createWindow()
    await flushMicrotasks()
    const win = getLatestWindow()

    showMainWindow()
    expect(getMainWindowRecoveryState().showRequested).toBe(true)

    // 首屏就绪前用户取消/关闭窗口
    closeMainWindow()
    expect(getMainWindowRecoveryState().showRequested).toBe(false)

    emitFirstContentReady(win)
    await createPromise
    await flushMicrotasks()

    expect(win.show).not.toHaveBeenCalled()
    expect(win.isVisible()).toBe(false)
  })

  it('defers maximize via pendingMaximize during silentStart cold hidden boot and restores maximize on first showMainWindow()', async () => {
    h.savedStateJson = JSON.stringify({
      width: 1100,
      height: 760,
      x: 150,
      y: 120,
      isMaximized: true
    })
    h.getAppConfig.mockResolvedValue({ silentStart: true, useWindowFrame: false })

    const createPromise = createWindow()
    await flushMicrotasks()
    const win = getLatestWindow()
    emitFirstContentReady(win)
    await createPromise
    await flushMicrotasks()

    // 冷启动静默隐藏期间不提前 maximize()，避免隐藏态尺寸失真与闪屏
    expect(win.isVisible()).toBe(false)
    expect(win.maximize).not.toHaveBeenCalled()
    expect(getMainWindowRecoveryState().pendingMaximize).toBe(true)

    // 首次展示时通过 pendingMaximize 恢复最大化
    showMainWindow()
    expect(win.maximize).toHaveBeenCalledTimes(1)
    expect(win.show).toHaveBeenCalledTimes(1)
    expect(win.isMaximized()).toBe(true)
    expect(getMainWindowRecoveryState().pendingMaximize).toBe(false)
  })

  it('maximizes on first presentation during non-silent startup without premature maximize before rendererFirstContentReady, and preserves isMaximized if minimized on close', async () => {
    h.savedStateJson = JSON.stringify({
      width: 1000,
      height: 700,
      x: 100,
      y: 100,
      isMaximized: true
    })
    h.getAppConfig.mockResolvedValue({ silentStart: false, useWindowFrame: false })

    const createPromise = createWindow()
    await flushMicrotasks()
    const win = getLatestWindow()

    // 首屏内容就绪前不提前调用 maximize()，避免 Win32 SW_MAXIMIZE 绕过 show:false 提前弹出白窗
    expect(win.maximize).not.toHaveBeenCalled()
    expect(win.show).not.toHaveBeenCalled()
    expect(getMainWindowRecoveryState().pendingMaximize).toBe(true)

    emitFirstContentReady(win)
    await createPromise
    await flushMicrotasks()

    expect(win.maximize).toHaveBeenCalledTimes(1)
    expect(win.show).toHaveBeenCalledTimes(1)
    expect(getMainWindowRecoveryState().pendingMaximize).toBe(false)

    // 模拟 Windows 下最大化窗口被最小化到任务栏时 IsZoomed 返回 false：关窗落盘不得冲掉 isMaximized=true
    win.minimize()
    win.maximized = false
    closeMainWindow()
    await flushMicrotasks()
    expect(JSON.parse(h.savedStateJson ?? '{}')).toMatchObject({
      width: 1000,
      height: 700,
      isMaximized: true
    })
  })

  it('restores and shows a taskbar-minimized window (isVisible=true && isMinimized=true) on triggerMainWindow() toggle instead of closing it', async () => {
    h.getAppConfig.mockResolvedValue({
      silentStart: false,
      triggerMainWindowBehavior: 'toggle'
    })
    const win = await createReadyVisibleWindow()

    // 正常可见且未最小化时，toggle 应隐藏关闭窗口（对照 working path）
    triggerMainWindow()
    await flushMicrotasks()
    expect(win.close).toHaveBeenCalledTimes(1)
    expect(win.isVisible()).toBe(false)

    // 重新显示并将窗口最小化到任务栏：此时 Electron 下 isVisible() === true 且 isMinimized() === true
    showMainWindow()
    const { activeProbeId } = getMainWindowRecoveryState()
    if (activeProbeId !== null) {
      emitHealthReport(win, activeProbeId, 'healthy', true)
    }
    win.minimize()
    expect(win.isVisible()).toBe(true)
    expect(win.isMinimized()).toBe(true)

    win.close.mockClear()
    win.hide.mockClear()
    win.restore.mockClear()
    win.show.mockClear()

    triggerMainWindow()
    await flushMicrotasks()

    expect(win.close).not.toHaveBeenCalled()
    expect(win.hide).not.toHaveBeenCalled()
    expect(win.restore).toHaveBeenCalledTimes(1)
    expect(win.show).toHaveBeenCalledTimes(1)
    expect(win.isMinimized()).toBe(false)
  })
})

describe('did-fail-load filtering & linear backoff retry', () => {
  it('never reloads on subframe failures (isMainFrame=false) or ERR_ABORTED (-3)', async () => {
    const win = await createReadyVisibleWindow()
    win.webContents.reload.mockClear()

    // 子框架加载失败
    win.webContents.emit(
      'did-fail-load',
      {},
      -105,
      'ERR_NAME_NOT_RESOLVED',
      'https://subframe.example.test',
      false
    )
    // 主框架 ERR_ABORTED (-3)
    win.webContents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'file:///index.html', true)

    await vi.advanceTimersByTimeAsync(5000)
    expect(win.webContents.reload).not.toHaveBeenCalled()
  })

  it('retries main-frame load failures up to 3 times with 300ms * attempt backoff, stops on 4th failure, and resets counter on did-finish-load', async () => {
    const win = await createReadyVisibleWindow()
    win.webContents.reload.mockClear()

    // 第 1 次重试：300ms
    win.webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', 'file:///index.html', true)
    await vi.advanceTimersByTimeAsync(299)
    expect(win.webContents.reload).toHaveBeenCalledTimes(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(win.webContents.reload).toHaveBeenCalledTimes(1)

    // 第 2 次重试：600ms
    win.webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', 'file:///index.html', true)
    await vi.advanceTimersByTimeAsync(599)
    expect(win.webContents.reload).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(win.webContents.reload).toHaveBeenCalledTimes(2)

    // 第 3 次重试：900ms
    win.webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', 'file:///index.html', true)
    await vi.advanceTimersByTimeAsync(899)
    expect(win.webContents.reload).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(win.webContents.reload).toHaveBeenCalledTimes(3)

    // 第 4 次失败达到上限，不再无限触发 reload
    win.webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', 'file:///index.html', true)
    await vi.advanceTimersByTimeAsync(5000)
    expect(win.webContents.reload).toHaveBeenCalledTimes(3)

    // did-finish-load 后计数清零，后续失败重新按 300ms (attempt 1) 退避重试
    win.webContents.emit('did-finish-load')
    win.webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', 'file:///index.html', true)
    await vi.advanceTimersByTimeAsync(299)
    expect(win.webContents.reload).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(win.webContents.reload).toHaveBeenCalledTimes(4)
  })
})

describe('system session/GPU/display monitors & preload dual-rAF health probe L1->L2->L3 self-healing', () => {
  it('filters child-process-gone and display-metrics-changed accurately, marks surfaceSuspectReason, and suppresses/cancels probes during lock-screen', async () => {
    const win = await createReadyVisibleWindow()
    registerSystemWindowMonitors()
    win.webContents.send.mockClear()
    win.webContents.invalidate.mockClear()

    // 忽略非 GPU 子进程退出 (Utility)
    const utilityGone: Details = { type: 'Utility', reason: 'crashed', exitCode: 1 }
    h.app.emit('child-process-gone', {}, utilityGone)
    expect(getMainWindowRecoveryState().surfaceSuspectReason).toBeNull()
    expect(win.webContents.send).not.toHaveBeenCalled()

    // 忽略仅 workArea 变动的 display-metrics-changed
    h.screen.emit('display-metrics-changed', {}, primaryFhdDisplay, ['workArea'])
    await vi.advanceTimersByTimeAsync(300)
    expect(getMainWindowRecoveryState().surfaceSuspectReason).toBeNull()
    expect(win.webContents.send).not.toHaveBeenCalled()

    // 响应 bounds / scaleFactor / rotation 变动（200ms 防抖后触发探针）
    for (const metric of ['bounds', 'scaleFactor', 'rotation'] as const) {
      h.screen.emit('display-metrics-changed', {}, primaryFhdDisplay, [metric])
      expect(getMainWindowRecoveryState().surfaceSuspectReason).toBe('display-changed')
      await vi.advanceTimersByTimeAsync(200)
      const probeId = getMainWindowRecoveryState().activeProbeId
      expect(probeId).not.toBeNull()
      if (probeId !== null) {
        emitHealthReport(win, probeId, 'healthy', true)
      }
      expect(getMainWindowRecoveryState().surfaceSuspectReason).toBeNull()
    }

    // unlock-screen 与 resume 正确标记并发起探针
    h.powerMonitor.emit('unlock-screen')
    expect(getMainWindowRecoveryState().surfaceSuspectReason).toBe('unlock-screen')
    const unlockProbeId = getMainWindowRecoveryState().activeProbeId
    expect(unlockProbeId).not.toBeNull()
    if (unlockProbeId !== null) {
      emitHealthReport(win, unlockProbeId, 'healthy', true)
    }

    h.powerMonitor.emit('resume')
    expect(getMainWindowRecoveryState().surfaceSuspectReason).toBe('system-resume')
    const resumeProbeId = getMainWindowRecoveryState().activeProbeId
    expect(resumeProbeId).not.toBeNull()

    // lock-screen 立即取消在途探针，并在锁屏期间抑制新探针与超时恢复
    win.webContents.reload.mockClear()
    win.webContents.send.mockClear()
    h.powerMonitor.emit('lock-screen')
    expect(getMainWindowRecoveryState().isScreenLocked).toBe(true)
    expect(getMainWindowRecoveryState().activeProbeId).toBeNull()

    // 即使推进超过 1500ms，已取消的在途探针也绝不会触发 ipc-timeout L2 reload
    await vi.advanceTimersByTimeAsync(2000)
    expect(win.webContents.reload).not.toHaveBeenCalled()

    // 锁屏期间 GPU 崩溃仍记录 gpu-process-gone 标记，但抑制探针派发，待解锁/展示后再探测
    const gpuGone: Details = { type: 'GPU', reason: 'crashed', exitCode: 1 }
    h.app.emit('child-process-gone', {}, gpuGone)
    expect(getMainWindowRecoveryState().surfaceSuspectReason).toBe('gpu-process-gone')
    expect(getMainWindowRecoveryState().activeProbeId).toBeNull()
    expect(win.webContents.send).not.toHaveBeenCalled()

    // 解锁后清除锁屏抑制并发起探针（且保留更高优先级的 gpu-process-gone 原因）
    h.powerMonitor.emit('unlock-screen')
    expect(getMainWindowRecoveryState().isScreenLocked).toBe(false)
    expect(getMainWindowRecoveryState().surfaceSuspectReason).toBe('gpu-process-gone')
    expect(getMainWindowRecoveryState().activeProbeId).not.toBeNull()
  })

  it('converges with zero side effects when health probe reports healthy or skipped-hidden', async () => {
    const win = await createReadyVisibleWindow()
    const activeWin = getActiveMainWindow()
    win.webContents.invalidate.mockClear()
    win.webContents.reload.mockClear()

    // skipped-hidden：零副作用，不调度复测或恢复
    scheduleWindowHealthProbe(activeWin, 'manual-check')
    const hiddenProbeId = getMainWindowRecoveryState().activeProbeId
    expect(hiddenProbeId).not.toBeNull()
    if (hiddenProbeId !== null) {
      emitHealthReport(win, hiddenProbeId, 'skipped-hidden', true)
    }
    await vi.advanceTimersByTimeAsync(2000)
    expect(getMainWindowRecoveryState().recoveryStage).toBe(0)
    expect(win.webContents.invalidate).not.toHaveBeenCalled()
    expect(win.webContents.reload).not.toHaveBeenCalled()
    expect(win.destroy).not.toHaveBeenCalled()

    // healthy：清理 suspect 状态并保持零副作用
    registerSystemWindowMonitors()
    h.powerMonitor.emit('resume')
    win.webContents.invalidate.mockClear()
    const healthyProbeId = getMainWindowRecoveryState().activeProbeId
    expect(healthyProbeId).not.toBeNull()
    if (healthyProbeId !== null) {
      emitHealthReport(win, healthyProbeId, 'healthy', true)
    }
    await vi.advanceTimersByTimeAsync(2000)
    expect(getMainWindowRecoveryState().surfaceSuspectReason).toBeNull()
    expect(getMainWindowRecoveryState().recoveryStage).toBe(0)
    expect(win.webContents.invalidate).not.toHaveBeenCalled()
    expect(win.webContents.reload).not.toHaveBeenCalled()
    expect(win.destroy).not.toHaveBeenCalled()
  })

  it.each(['win32', 'linux'] as const)(
    'enters L1 on first raf-stalled (hasRootContent=true), calls webContents.invalidate(), and reprobes after 350ms (%s)',
    async (platform) => {
      setPlatform(platform)
      const win = await createReadyVisibleWindow()
      const activeWin = getActiveMainWindow()
      win.webContents.invalidate.mockClear()
      win.webContents.send.mockClear()
      win.setTitleBarOverlay.mockClear()

      scheduleWindowHealthProbe(activeWin, 'unlock-screen')
      const firstProbeId = getMainWindowRecoveryState().activeProbeId
      expect(firstProbeId).not.toBeNull()
      win.webContents.send.mockClear()

      if (firstProbeId !== null) {
        emitHealthReport(win, firstProbeId, 'raf-stalled', true)
      }

      expect(getMainWindowRecoveryState().recoveryStage).toBe(1)
      expect(win.webContents.invalidate).toHaveBeenCalledTimes(1)
      expect(win.setTitleBarOverlay).toHaveBeenCalledTimes(platform === 'win32' ? 1 : 0)
      expect(win.webContents.reload).not.toHaveBeenCalled()

      // 350ms 到期前不提前复测
      await vi.advanceTimersByTimeAsync(349)
      expect(win.webContents.send).not.toHaveBeenCalled()

      // 350ms 到期派发 l1-verify 探针
      await vi.advanceTimersByTimeAsync(1)
      expect(win.webContents.send).toHaveBeenCalledTimes(1)
      const l1VerifyProbeId = getMainWindowRecoveryState().activeProbeId
      expect(l1VerifyProbeId).not.toBeNull()

      // L1 复测成功回报 healthy -> 收敛回 stage 0，不升级 L2
      if (l1VerifyProbeId !== null) {
        emitHealthReport(win, l1VerifyProbeId, 'healthy', true)
      }
      expect(getMainWindowRecoveryState().recoveryStage).toBe(0)
      expect(win.webContents.reload).not.toHaveBeenCalled()
    }
  )

  it.each(['empty-root', 'ipc-timeout', 'l1-raf-stalled'] as const)(
    'escalates to L2 gated reload + 250ms reprobe on %s',
    async (triggerCase) => {
      const win = await createReadyVisibleWindow()
      const activeWin = getActiveMainWindow()
      win.webContents.reload.mockClear()

      scheduleWindowHealthProbe(activeWin, 'system-resume')
      const initialProbeId = getMainWindowRecoveryState().activeProbeId
      expect(initialProbeId).not.toBeNull()

      if (triggerCase === 'empty-root' && initialProbeId !== null) {
        emitHealthReport(win, initialProbeId, 'empty-root', false)
      } else if (triggerCase === 'ipc-timeout') {
        await vi.advanceTimersByTimeAsync(1499)
        expect(win.webContents.reload).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
      } else if (triggerCase === 'l1-raf-stalled' && initialProbeId !== null) {
        emitHealthReport(win, initialProbeId, 'raf-stalled', true)
        expect(getMainWindowRecoveryState().recoveryStage).toBe(1)
        await vi.advanceTimersByTimeAsync(350)
        const l1ProbeId = getMainWindowRecoveryState().activeProbeId
        expect(l1ProbeId).not.toBeNull()
        if (l1ProbeId !== null) {
          emitHealthReport(win, l1ProbeId, 'raf-stalled', true)
        }
      }

      // 已进入 L2 并触发 reload()
      expect(getMainWindowRecoveryState().recoveryStage).toBe(2)
      expect(win.webContents.reload).toHaveBeenCalledTimes(1)
      win.webContents.send.mockClear()

      // 受 waitForInitialContent 门控：rendererFirstContentReady 到达前不会提前发 l2-verify 探针
      await vi.advanceTimersByTimeAsync(600)
      expect(win.webContents.send).not.toHaveBeenCalled()

      // 首屏内容就绪后，等待 250ms 派发 l2-verify 复测探针
      emitFirstContentReady(win)
      await flushMicrotasks()
      await vi.advanceTimersByTimeAsync(249)
      expect(win.webContents.send).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(win.webContents.send).toHaveBeenCalledTimes(1)

      // L2 复测回报 healthy 时正常收敛，不升级至 L3
      const l2ProbeId = getMainWindowRecoveryState().activeProbeId
      expect(l2ProbeId).not.toBeNull()
      if (l2ProbeId !== null) {
        emitHealthReport(win, l2ProbeId, 'healthy', true)
      }
      expect(getMainWindowRecoveryState().recoveryStage).toBe(0)
      expect(win.destroy).not.toHaveBeenCalled()
    }
  )

  it('escalates from L2 failure to L3 window rebuild and trips the 3-rebuilds-per-60s sliding-window circuit breaker', async () => {
    const firstWin = await createReadyVisibleWindow()
    expect(h.windows).toHaveLength(1)

    // 完整走完一次 L1 -> L2 -> L3 重建（第 1 次重建）
    scheduleWindowHealthProbe(getActiveMainWindow(), 'gpu-process-gone')
    const p1 = getMainWindowRecoveryState().activeProbeId
    if (p1 !== null) {
      emitHealthReport(firstWin, p1, 'raf-stalled', true)
    }
    expect(getMainWindowRecoveryState().recoveryStage).toBe(1)

    await vi.advanceTimersByTimeAsync(350)
    const p2 = getMainWindowRecoveryState().activeProbeId
    if (p2 !== null) {
      emitHealthReport(firstWin, p2, 'raf-stalled', true)
    }
    expect(getMainWindowRecoveryState().recoveryStage).toBe(2)
    expect(firstWin.webContents.reload).toHaveBeenCalledTimes(1)

    emitFirstContentReady(firstWin)
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(250)
    const p3 = getMainWindowRecoveryState().activeProbeId
    if (p3 !== null) {
      emitHealthReport(firstWin, p3, 'raf-stalled', true)
    }

    // 旧窗口已销毁，新建第 2 个 BrowserWindow 实例并在首屏就绪后展示
    expect(firstWin.destroy).toHaveBeenCalledTimes(1)
    await flushMicrotasks()
    expect(h.windows).toHaveLength(2)
    const secondWin = getLatestWindow()
    expect(secondWin).not.toBe(firstWin)
    emitFirstContentReady(secondWin)
    await flushMicrotasks()
    expect(secondWin.show).toHaveBeenCalledTimes(1)

    const driveFailureFromShowProbeToL3 = async (win: MockBrowserWindowInstance): Promise<void> => {
      const showProbeId = getMainWindowRecoveryState().activeProbeId
      expect(showProbeId).not.toBeNull()
      if (showProbeId !== null) {
        emitHealthReport(win, showProbeId, 'empty-root', false)
      }
      expect(getMainWindowRecoveryState().recoveryStage).toBe(2)
      emitFirstContentReady(win)
      await flushMicrotasks()
      await vi.advanceTimersByTimeAsync(250)
      const l2VerifyId = getMainWindowRecoveryState().activeProbeId
      expect(l2VerifyId).not.toBeNull()
      if (l2VerifyId !== null) {
        emitHealthReport(win, l2VerifyId, 'empty-root', false)
      }
      await flushMicrotasks()
    }

    // 第 2 次 L3 重建：secondWin -> thirdWin
    await driveFailureFromShowProbeToL3(secondWin)
    expect(secondWin.destroy).toHaveBeenCalledTimes(1)
    expect(h.windows).toHaveLength(3)
    const thirdWin = getLatestWindow()
    emitFirstContentReady(thirdWin)
    await flushMicrotasks()
    expect(thirdWin.show).toHaveBeenCalledTimes(1)

    // 第 3 次 L3 重建：thirdWin -> fourthWin（达到 60s 内 3 次上限）
    await driveFailureFromShowProbeToL3(thirdWin)
    expect(thirdWin.destroy).toHaveBeenCalledTimes(1)
    expect(h.windows).toHaveLength(4)
    const fourthWin = getLatestWindow()
    emitFirstContentReady(fourthWin)
    await flushMicrotasks()
    expect(fourthWin.show).toHaveBeenCalledTimes(1)

    // 第 4 次连续失败（仍在 60s 滑动窗内）：触发熔断，停止销毁与重建
    h.loggerError.mockClear()
    await driveFailureFromShowProbeToL3(fourthWin)
    expect(fourthWin.destroy).not.toHaveBeenCalled()
    expect(h.windows).toHaveLength(4)
    expect(h.loggerError).toHaveBeenCalledWith(expect.stringContaining('stop L3 auto-recovery'))

    // 推进超过 60s 滑动窗口后，旧重建记录过期，L3 自愈能力重新放行
    await vi.advanceTimersByTimeAsync(60_001)
    scheduleWindowHealthProbe(getActiveMainWindow(), 'post-cooldown')
    const postCooldownProbeId = getMainWindowRecoveryState().activeProbeId
    if (postCooldownProbeId !== null) {
      emitHealthReport(fourthWin, postCooldownProbeId, 'empty-root', false)
    }
    await flushMicrotasks()
    expect(fourthWin.destroy).toHaveBeenCalledTimes(1)
    expect(h.windows).toHaveLength(5)
  })

  it('replays latest custom overlay via applyMainWindowTitleBarOverlay on win32 L1 nudge and skips setTitleBarOverlay when useWindowFrame is true', async () => {
    setPlatform('win32')
    const win = await createReadyVisibleWindow()
    const customOverlay = { height: 47, color: '#1a1b26', symbolColor: '#c0caf5' }

    win.setTitleBarOverlay.mockClear()
    applyMainWindowTitleBarOverlay(customOverlay)
    expect(win.setTitleBarOverlay).toHaveBeenCalledTimes(1)
    expect(win.setTitleBarOverlay).toHaveBeenCalledWith(customOverlay)
    expect(getMainWindowRecoveryState().lastTitleBarOverlay).toEqual(customOverlay)

    win.setTitleBarOverlay.mockClear()
    scheduleWindowHealthProbe(getActiveMainWindow(), 'unlock-screen')
    const probeId = getMainWindowRecoveryState().activeProbeId
    if (probeId !== null) {
      emitHealthReport(win, probeId, 'raf-stalled', true)
    }
    expect(win.setTitleBarOverlay).toHaveBeenCalledTimes(1)
    expect(win.setTitleBarOverlay).toHaveBeenCalledWith(customOverlay)

    // 原生系统边框模式下不调用 setTitleBarOverlay
    resetMainWindowRuntimeForTests()
    h.windows.length = 0
    h.getAppConfig.mockResolvedValue({ silentStart: false, useWindowFrame: true })
    const framedWin = await createReadyVisibleWindow()
    framedWin.setTitleBarOverlay.mockClear()
    applyMainWindowTitleBarOverlay(customOverlay)
    expect(framedWin.setTitleBarOverlay).not.toHaveBeenCalled()
  })

  it('fast-tracks directly to L2 reload on repeated raf-stalled after gpu-process-gone even if first L1 nudge recovered', async () => {
    const win = await createReadyVisibleWindow()
    registerSystemWindowMonitors()
    win.webContents.reload.mockClear()

    // GPU 崩溃 -> 第 1 次 raf-stalled 先尝试 L1 并成功恢复 healthy
    const gpuGone: Details = { type: 'GPU', reason: 'crashed', exitCode: 1 }
    h.app.emit('child-process-gone', {}, gpuGone)
    const firstProbeId = getMainWindowRecoveryState().activeProbeId
    expect(firstProbeId).not.toBeNull()
    if (firstProbeId !== null) {
      emitHealthReport(win, firstProbeId, 'raf-stalled', true)
    }
    expect(getMainWindowRecoveryState().recoveryStage).toBe(1)

    await vi.advanceTimersByTimeAsync(350)
    const l1VerifyId = getMainWindowRecoveryState().activeProbeId
    if (l1VerifyId !== null) {
      emitHealthReport(win, l1VerifyId, 'healthy', true)
    }
    expect(getMainWindowRecoveryState().recoveryStage).toBe(0)
    expect(win.webContents.reload).not.toHaveBeenCalled()

    // 同一 GPU 崩溃周期内第 2 次出现 raf-stalled -> 跳过 L1 直接升级 L2 reload
    scheduleWindowHealthProbe(getActiveMainWindow(), 'unlock-screen')
    const secondStallProbeId = getMainWindowRecoveryState().activeProbeId
    if (secondStallProbeId !== null) {
      emitHealthReport(win, secondStallProbeId, 'raf-stalled', true)
    }
    expect(getMainWindowRecoveryState().recoveryStage).toBe(2)
    expect(win.webContents.reload).toHaveBeenCalledTimes(1)
  })

  it('defers health probe dispatch while main frame is loading until did-finish-load + 50ms without false ipc-timeout', async () => {
    const win = await createReadyVisibleWindow()
    win.webContents.send.mockClear()
    win.webContents.reload.mockClear()
    win.webContents.loadingMainFrame = true

    scheduleWindowHealthProbe(getActiveMainWindow(), 'system-resume')
    expect(win.webContents.send).not.toHaveBeenCalled()
    expect(getMainWindowRecoveryState().activeProbeId).toBeNull()

    // 主框架仍在加载超过 2000ms 时不会触发假 ipc-timeout reload
    await vi.advanceTimersByTimeAsync(2000)
    expect(win.webContents.reload).not.toHaveBeenCalled()
    expect(win.webContents.send).not.toHaveBeenCalled()

    // did-finish-load 后再等待 50ms 派发探针
    win.webContents.loadingMainFrame = false
    win.webContents.emit('did-finish-load')
    await vi.advanceTimersByTimeAsync(49)
    expect(win.webContents.send).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(win.webContents.send).toHaveBeenCalledTimes(1)
    expect(getMainWindowRecoveryState().activeProbeId).not.toBeNull()
  })

  it('bounds main-frame loading wait to 5000ms so a permanently stalled L2 reload escalates to L3 rebuild and mid-probe navigation is not dropped', async () => {
    const firstWin = await createReadyVisibleWindow()
    markInitialRendererReady()

    // 场景 A：探针发出后中途发生主框架导航（loadingMainFrame 变 true），1500ms 到期时不丢弃恢复而是转入有界加载等待
    scheduleWindowHealthProbe(getActiveMainWindow(), 'mid-probe-nav')
    expect(getMainWindowRecoveryState().activeProbeId).not.toBeNull()
    firstWin.webContents.send.mockClear()
    firstWin.webContents.reload.mockClear()
    firstWin.webContents.loadingMainFrame = true

    await vi.advanceTimersByTimeAsync(1500)
    expect(firstWin.webContents.reload).not.toHaveBeenCalled()
    expect(getMainWindowRecoveryState().activeProbeId).toBeNull()

    // 导航在有界等待期内完成 -> 50ms 后补发新探针
    await vi.advanceTimersByTimeAsync(1000)
    firstWin.webContents.loadingMainFrame = false
    firstWin.webContents.emit('did-finish-load')
    await vi.advanceTimersByTimeAsync(50)
    expect(firstWin.webContents.send).toHaveBeenCalledTimes(1)
    const resumedProbeId = getMainWindowRecoveryState().activeProbeId
    expect(resumedProbeId).not.toBeNull()

    // 场景 B：进入 L2 reload 后导航永久挂死（loadingMainFrame 恒为 true 且无 rendererFirstContentReady / did-finish-load）
    if (resumedProbeId !== null) {
      emitHealthReport(firstWin, resumedProbeId, 'empty-root', false)
    }
    expect(getMainWindowRecoveryState().recoveryStage).toBe(2)
    expect(firstWin.webContents.reload).toHaveBeenCalledTimes(1)
    firstWin.webContents.loadingMainFrame = true

    // waitForInitialContent 5000ms 兜底超时 + 250ms l2-verify 调度延迟
    await vi.advanceTimersByTimeAsync(5250)
    expect(firstWin.destroy).not.toHaveBeenCalled()

    // 有界加载等待 5000ms 到期前 1ms 仍等待，到期时升级至 L3 销毁旧窗口并重建新窗口
    await vi.advanceTimersByTimeAsync(4999)
    expect(firstWin.destroy).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await flushMicrotasks()

    expect(firstWin.destroy).toHaveBeenCalledTimes(1)
    const rebuiltWin = getLatestWindow()
    expect(rebuiltWin).not.toBe(firstWin)
    emitFirstContentReady(rebuiltWin)
    await flushMicrotasks()
    expect(rebuiltWin.show).toHaveBeenCalledTimes(1)
  })

  it('gates showMainWindow() behind rendererFirstContentReady when hidden window has crashed or has an in-flight L2 reload', async () => {
    const win = await createReadyVisibleWindow()
    markInitialRendererReady()

    // 隐藏窗口发生崩溃（render-process-gone 尚未触发，isCrashed()===true）时请求展示
    closeMainWindow()
    await flushMicrotasks()
    expect(win.isVisible()).toBe(false)

    win.show.mockClear()
    win.webContents.reload.mockClear()
    win.webContents.crashed = true

    showMainWindow()
    expect(win.webContents.reload).toHaveBeenCalledTimes(1)
    expect(win.show).not.toHaveBeenCalled()

    // reload 启动新渲染进程并上报首屏就绪后才真正 show()
    win.webContents.crashed = false
    emitFirstContentReady(win)
    await flushMicrotasks()
    expect(win.show).toHaveBeenCalledTimes(1)
    expect(win.isVisible()).toBe(true)

    // 触发 L2 reload 期间用户先关闭隐藏窗口，随后在 reload 完成前再次 showMainWindow()
    const showProbeId = getMainWindowRecoveryState().activeProbeId
    if (showProbeId !== null) {
      emitHealthReport(win, showProbeId, 'empty-root', false)
    }
    expect(getMainWindowRecoveryState().recoveryStage).toBe(2)

    closeMainWindow()
    await flushMicrotasks()
    expect(win.isVisible()).toBe(false)

    win.show.mockClear()
    showMainWindow()
    // 在途 reload 完成前绝不提前展示半加载窗口
    expect(win.show).not.toHaveBeenCalled()

    emitFirstContentReady(win)
    await flushMicrotasks()
    expect(win.show).toHaveBeenCalledTimes(1)
    expect(win.isVisible()).toBe(true)
  })

  it('preserves unsaved in-memory resize/maximize state across post-boot L3 rebuild and render-process-gone recovery, honors pending showRequested, and trips crash circuit breaker', async () => {
    const firstWin = await createReadyVisibleWindow()
    markInitialRendererReady()

    // 运行期用户调整尺寸/坐标并最大化（仅在内存中，尚未通过关窗落盘）
    firstWin.contentBounds = { x: 240, y: 160, width: 1280, height: 820 }
    firstWin.emit('resize')
    firstWin.maximize()
    expect(h.savedStateJson).toBeNull()

    // 触发 post-boot (initialRendererReady=true) 下的 L3 重建：必须恢复 1280x820 普通尺寸与最大化状态并自动展示
    scheduleWindowHealthProbe(getActiveMainWindow(), 'post-boot-l3')
    const p1 = getMainWindowRecoveryState().activeProbeId
    if (p1 !== null) {
      emitHealthReport(firstWin, p1, 'empty-root', false)
    }
    emitFirstContentReady(firstWin)
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(250)
    const p2 = getMainWindowRecoveryState().activeProbeId
    if (p2 !== null) {
      emitHealthReport(firstWin, p2, 'empty-root', false)
    }
    await flushMicrotasks()

    const l3Win = getLatestWindow()
    expect(l3Win).not.toBe(firstWin)
    expect(l3Win.options).toMatchObject({ x: 240, y: 160, width: 1280, height: 820 })
    emitFirstContentReady(l3Win)
    await flushMicrotasks()
    expect(l3Win.show).toHaveBeenCalledTimes(1)
    expect(l3Win.maximize).toHaveBeenCalledTimes(1)

    // 用户取消最大化并改为 1160x740（仅内存态），随后发生 render-process-gone 崩溃（第 1 次）
    l3Win.unmaximize()
    l3Win.contentBounds = { x: 180, y: 120, width: 1160, height: 740 }
    l3Win.emit('resize')
    l3Win.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
    await flushMicrotasks()

    const crashRecoveredWin1 = getLatestWindow()
    expect(crashRecoveredWin1).not.toBe(l3Win)
    expect(crashRecoveredWin1.options).toMatchObject({ x: 180, y: 120, width: 1160, height: 740 })
    emitFirstContentReady(crashRecoveredWin1)
    await flushMicrotasks()
    expect(crashRecoveredWin1.show).toHaveBeenCalledTimes(1)
    expect(crashRecoveredWin1.maximize).not.toHaveBeenCalled()

    // 隐藏状态下先触发 showMainWindow() (isCrashed=true 挂起 showRequested=true)，随即到达 render-process-gone（第 2 次）：不得吞掉展示请求
    closeMainWindow()
    await flushMicrotasks()
    crashRecoveredWin1.webContents.crashed = true
    showMainWindow()
    expect(getMainWindowRecoveryState().showRequested).toBe(true)
    crashRecoveredWin1.webContents.emit('render-process-gone', {}, { reason: 'oom', exitCode: 1 })
    await flushMicrotasks()

    const crashRecoveredWin2 = getLatestWindow()
    expect(crashRecoveredWin2).not.toBe(crashRecoveredWin1)
    emitFirstContentReady(crashRecoveredWin2)
    await flushMicrotasks()
    expect(crashRecoveredWin2.show).toHaveBeenCalledTimes(1)

    // 第 3 次崩溃仍正常恢复，第 4 次（60s 内 >3 次）触发崩溃熔断停止自动重建
    crashRecoveredWin2.webContents.emit(
      'render-process-gone',
      {},
      { reason: 'crashed', exitCode: 1 }
    )
    await flushMicrotasks()
    const crashRecoveredWin3 = getLatestWindow()
    emitFirstContentReady(crashRecoveredWin3)
    await flushMicrotasks()
    expect(crashRecoveredWin3.show).toHaveBeenCalledTimes(1)

    const countBeforeBreaker = h.windows.length
    h.loggerError.mockClear()
    crashRecoveredWin3.webContents.emit(
      'render-process-gone',
      {},
      { reason: 'crashed', exitCode: 1 }
    )
    await flushMicrotasks()
    expect(h.windows).toHaveLength(countBeforeBreaker)
    expect(h.loggerError).toHaveBeenCalledWith(
      expect.stringContaining('Main window renderer crashed 4 times')
    )
  })
})
