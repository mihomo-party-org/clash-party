import { join } from 'path'
import { readFileSync } from 'fs'
import { app, BrowserWindow, Menu, powerMonitor, screen, shell, type IpcMainEvent } from 'electron'
import { is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { getAppConfig } from './config'
import { quitWithoutCore } from './core/manager'
import { hideDockIcon, showDockIcon } from './resolve/tray'
import { dataDir } from './utils/dirs'
import { mainWindowLogger } from './utils/logger'
import { atomicWriteFileSync } from './utils/safeFile'
import { isHttpUrl } from './utils/url'

interface WindowState {
  width: number
  height: number
  x?: number
  y?: number
  isMaximized?: boolean
}

// 内存态，最大化期间保留上次普通尺寸（#1954）。
let windowState: WindowState = { width: 800, height: 600 }

function windowStateFile(): string {
  return join(dataDir(), 'window-state.json')
}

// 拒绝 NaN/Infinity/0/负/小数；坐标副屏可为负。
function isValidSize(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n > 0
}

function isValidCoord(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n)
}

function loadWindowState(): WindowState {
  try {
    const parsed = JSON.parse(readFileSync(windowStateFile(), 'utf-8')) as Partial<WindowState>
    if (isValidSize(parsed.width) && isValidSize(parsed.height)) {
      return {
        width: parsed.width,
        height: parsed.height,
        x: isValidCoord(parsed.x) ? parsed.x : undefined,
        y: isValidCoord(parsed.y) ? parsed.y : undefined,
        isMaximized: parsed.isMaximized === true
      }
    }
  } catch {
    // 缺失/损坏，回退默认
  }
  return { width: 800, height: 600 }
}

function isNormalWindow(window: BrowserWindow): boolean {
  return !window.isMaximized() && !window.isMinimized() && !window.isFullScreen()
}

// 仅可见时采集（隐藏态 bounds 脏）。getContentBounds 防 Win DPI 逐次变大（#1857）；
// trackBounds=false 只记最大化标志（unmaximize 尺寸未稳定）（#1954）。
function updateWindowState(window: BrowserWindow, trackBounds = true): void {
  if (window.isDestroyed() || !window.isVisible()) return
  try {
    if (trackBounds && isNormalWindow(window)) {
      const bounds = window.getContentBounds()
      windowState.width = bounds.width
      windowState.height = bounds.height
      windowState.x = bounds.x
      windowState.y = bounds.y
    }
    if (!window.isMinimized()) {
      windowState.isMaximized = window.isMaximized()
    }
  } catch {
    // 窗口销毁中
  }
}

function persistWindowState(): void {
  try {
    atomicWriteFileSync(windowStateFile(), JSON.stringify(windowState))
  } catch (error) {
    void mainWindowLogger.error('Failed to persist window state', error)
  }
}

// 采集 + 落盘。仅关窗/退出/会话结束调用（resize 只入内存）。
function saveWindowState(window: BrowserWindow): void {
  updateWindowState(window)
  persistWindowState()
}

function isBoundsVisibleOnAnyDisplay(bounds: {
  x: number
  y: number
  width: number
  height: number
}): boolean {
  if (bounds.width <= 0 || bounds.height <= 0) return true
  const displays = screen.getAllDisplays()
  // 远程桌面/显示器切换瞬间可能短暂返回空列表，此时不误重置窗口位置
  if (displays.length === 0) return true
  const minVisibleWidth = Math.min(bounds.width, 100)
  const minVisibleHeight = Math.min(bounds.height, 40)
  return displays.some((d) => {
    const area = d.workArea ?? d.bounds
    const overlapX =
      Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x)
    const overlapY =
      Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y)
    return overlapX >= minVisibleWidth && overlapY >= minVisibleHeight
  })
}

function ensureVisibleOnScreen(state: WindowState): WindowState {
  const { x, y } = state
  if (x === undefined || y === undefined) return state
  if (isBoundsVisibleOnAnyDisplay({ x, y, width: state.width, height: state.height })) return state
  // 屏外：丢坐标居中，留尺寸/最大化。
  return { width: state.width, height: state.height, isMaximized: state.isMaximized }
}

function ensureLiveWindowVisible(window: BrowserWindow): void {
  if (window.isDestroyed() || !isNormalWindow(window)) return
  try {
    if (!isBoundsVisibleOnAnyDisplay(window.getContentBounds())) {
      window.center()
    }
  } catch {
    // 窗口销毁中
  }
}

export let mainWindow: BrowserWindow | null = null
let quitTimeout: NodeJS.Timeout | null = null
let createWindowPromise: Promise<void> | null = null
let initialRendererReady = false

// 窗口在 renderer 首屏内容（路由 + 侧边栏）就绪后再显示，避免 lazy chunk 未加载完就展示空白主区。
function waitForInitialContent(window: BrowserWindow): Promise<void> {
  let resolvePromise!: () => void
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve
  })
  const { webContents } = window
  let finished = false
  const finish = (): void => {
    if (finished) return
    finished = true
    clearTimeout(timeout)
    webContents.off('ipc-message', onIpcMessage)
    window.off('closed', onClosed)
    resolvePromise()
  }
  const onIpcMessage = (_event: IpcMainEvent, channel: string): void => {
    if (channel === 'rendererFirstContentReady') finish()
  }
  const onClosed = (): void => finish()
  // 内容就绪信号的兜底超时，避免 renderer 异常时窗口永不显示。
  const timeout = setTimeout(finish, 5000)
  webContents.on('ipc-message', onIpcMessage)
  window.once('closed', onClosed)
  return promise
}

// 主窗口 renderer 崩溃自动恢复的防抖，避免崩溃循环时无限重建
const MAIN_WINDOW_CRASH_WINDOW = 60 * 1000
const MAIN_WINDOW_MAX_CRASH_RECOVERIES = 3
let mainWindowCrashTimestamps: number[] = []
let surfaceMonitorsRegistered = false
let needsRecreateOnShow = false
let needsInvalidateOnShow = false
let surfaceRecreateTimestamps: number[] = []
type AutoQuitWithoutCoreMode = NonNullable<IAppConfig['autoQuitWithoutCoreMode']>

function canRecreateStaleSurface(): boolean {
  const now = Date.now()
  surfaceRecreateTimestamps = surfaceRecreateTimestamps.filter(
    (timestamp) => now - timestamp < MAIN_WINDOW_CRASH_WINDOW
  )
  if (surfaceRecreateTimestamps.length >= MAIN_WINDOW_MAX_CRASH_RECOVERIES) {
    return false
  }
  surfaceRecreateTimestamps.push(now)
  return true
}

// 远程桌面/虚拟显示器切换或 GPU 进程重启时，隐藏态 BrowserWindow 的合成表面可能失效但
// render-process-gone 不会触发；此处仅记脏标记，留到下次真正打开窗口时再处理。
function handleSurfaceTransition(reason: string, recreateWhenHidden: boolean): void {
  if (!mainWindow || mainWindow.isDestroyed()) return

  if (!mainWindow.isVisible() || mainWindow.isMinimized()) {
    if (recreateWhenHidden) {
      needsRecreateOnShow = true
    } else {
      needsInvalidateOnShow = true
    }
    return
  }

  ensureLiveWindowVisible(mainWindow)
  try {
    mainWindow.webContents.invalidate()
  } catch (error) {
    void mainWindowLogger.warn(`Failed to invalidate window surface after ${reason}`, error)
  }
}

function ensureSurfaceTransitionMonitors(): void {
  if (surfaceMonitorsRegistered) return
  surfaceMonitorsRegistered = true

  app?.on?.('child-process-gone', (_event, details) => {
    if (details.type !== 'GPU') return
    void mainWindowLogger.warn('GPU process gone', details.reason)
    handleSurfaceTransition('gpu-gone', true)
  })

  const recreateOnDisplayChange = process.platform === 'win32'
  screen?.on?.('display-added', () =>
    handleSurfaceTransition('display-added', recreateOnDisplayChange)
  )
  screen?.on?.('display-removed', () =>
    handleSurfaceTransition('display-removed', recreateOnDisplayChange)
  )
  screen?.on?.('display-metrics-changed', (_event, _display, changedMetrics) => {
    const hasGeometryOrScaleChange =
      changedMetrics.includes('bounds') || changedMetrics.includes('scaleFactor')
    if (!hasGeometryOrScaleChange && !changedMetrics.includes('workArea')) {
      return
    }
    handleSurfaceTransition(
      'display-metrics-changed',
      recreateOnDisplayChange && hasGeometryOrScaleChange
    )
  })

  if (process.platform === 'win32') {
    powerMonitor?.on?.('unlock-screen', () => handleSurfaceTransition('unlock-screen', false))
    powerMonitor?.on?.('resume', () => handleSurfaceTransition('resume', false))
  }
}

function flushPendingInvalidate(window: BrowserWindow): void {
  if (!needsInvalidateOnShow && !needsRecreateOnShow) return
  needsRecreateOnShow = false
  needsInvalidateOnShow = false
  try {
    window.webContents.invalidate()
  } catch {
    // 窗口销毁中
  }
}

function revealMainWindow(window: BrowserWindow): void {
  if (window.isDestroyed()) return
  if (window.isMinimized()) {
    window.restore()
  }
  ensureLiveWindowVisible(window)
  window.show()
  window.focusOnWebView()
  flushPendingInvalidate(window)
}

function recreateStaleMainWindow(staleWindow: BrowserWindow, restoreMaximized: boolean): void {
  if (mainWindow !== staleWindow || staleWindow.isDestroyed()) return
  persistWindowState()
  void mainWindowLogger.info(
    'Main window surface marked stale after display or GPU transition, recreating before show'
  )
  mainWindow = null
  staleWindow.destroy()

  void createWindow()
    .then(() => {
      clearQuitTimeout()
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (restoreMaximized && !mainWindow.isMaximized()) {
          mainWindow.maximize()
        }
        revealMainWindow(mainWindow)
      }
    })
    .catch((error) => mainWindowLogger.error('Failed to show main window', error))
}

export async function createWindow(): Promise<void> {
  if (createWindowPromise) return createWindowPromise
  if (mainWindow && !mainWindow.isDestroyed()) return

  createWindowPromise = createWindowWithRecovery().finally(() => {
    createWindowPromise = null
  })
  return createWindowPromise
}

export function markInitialRendererReady(): void {
  initialRendererReady = true
}

async function createWindowWithRecovery(): Promise<void> {
  const maxCreateAttempts = 3
  for (let attempt = 1; attempt <= maxCreateAttempts; attempt++) {
    try {
      await createWindowInternal()
      return
    } catch (error) {
      const crashRecoveryExhausted =
        mainWindowCrashTimestamps.length > MAIN_WINDOW_MAX_CRASH_RECOVERIES
      if (attempt === maxCreateAttempts || crashRecoveryExhausted) throw error

      const failedWindow = mainWindow
      mainWindow = null
      if (failedWindow && !failedWindow.isDestroyed()) failedWindow.destroy()
      await mainWindowLogger.warn(
        `Main window creation failed (attempt ${attempt}/${maxCreateAttempts}), recreating`,
        error
      )
      await new Promise((resolve) => setTimeout(resolve, attempt * 250))
    }
  }
}

async function createWindowInternal(): Promise<void> {
  const {
    useWindowFrame = false,
    silentStart = false,
    autoQuitWithoutCore = false,
    autoQuitWithoutCoreDelay = 60,
    autoQuitWithoutCoreMode = 'core'
  } = await getAppConfig()

  ensureSurfaceTransitionMonitors()
  needsRecreateOnShow = false
  needsInvalidateOnShow = false

  windowState = ensureVisibleOnScreen(loadWindowState())
  const savedState = windowState

  Menu.setApplicationMenu(null)
  mainWindow = new BrowserWindow({
    minWidth: 800,
    minHeight: 600,
    width: savedState.width,
    height: savedState.height,
    x: savedState.x,
    y: savedState.y,
    show: false,
    frame: useWindowFrame,
    fullscreenable: false,
    titleBarStyle: useWindowFrame ? 'default' : 'hidden',
    titleBarOverlay: useWindowFrame
      ? false
      : {
          height: 47
        },
    autoHideMenuBar: true,
    // Win 显式指定 icon，避免异常/恢复路径下任务栏与窗口图标依赖默认 exe
    ...(process.platform === 'linux' || process.platform === 'win32' ? { icon: icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      spellcheck: false,
      sandbox: false,
      devTools: true
    }
  })

  if (savedState.isMaximized && !silentStart) {
    mainWindow.maximize()
  }

  setupWindowEvents(mainWindow)

  if (is.dev) {
    mainWindow.webContents.openDevTools()
  }

  const initialContentPromise = waitForInitialContent(mainWindow)

  // 加载失败自动重试；createWindow 不再 await load，避免阻塞内容就绪门控
  mainWindow.webContents.on('did-fail-load', () => {
    mainWindow?.webContents.reload()
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    void mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  await initialContentPromise
  if (!mainWindow || mainWindow.isDestroyed()) return

  if (autoQuitWithoutCore && !mainWindow.isVisible()) {
    scheduleQuitWithoutCore(autoQuitWithoutCoreDelay, autoQuitWithoutCoreMode)
  }

  // 开发模式下始终显示窗口
  if (!silentStart || is.dev) {
    clearQuitTimeout()
    mainWindow.show()
    mainWindow.focusOnWebView()
  }
}

function setupWindowEvents(window: BrowserWindow): void {
  // renderer 崩溃时外壳仍在（isDestroyed() 为 false）、did-fail-load 不触发，会白屏；销毁并按需重建
  window.webContents.on('render-process-gone', (_event, details) => {
    mainWindowLogger.error('Main window render process gone', details.reason).catch(() => {})

    if (mainWindow !== window || window.isDestroyed()) return

    const wasVisible = window.isVisible()

    mainWindow = null
    window.destroy()

    const now = Date.now()
    mainWindowCrashTimestamps = mainWindowCrashTimestamps.filter(
      (timestamp) => now - timestamp < MAIN_WINDOW_CRASH_WINDOW
    )
    mainWindowCrashTimestamps.push(now)

    if (mainWindowCrashTimestamps.length > MAIN_WINDOW_MAX_CRASH_RECOVERIES) {
      mainWindowLogger
        .error(
          `Main window renderer crashed ${mainWindowCrashTimestamps.length} times within ${MAIN_WINDOW_CRASH_WINDOW}ms, stop auto-recovery`
        )
        .catch(() => {})
      return
    }

    // 可见时立即重建，否则留待下次 showMainWindow()，避免后台崩溃突然弹窗
    if (wasVisible || !initialRendererReady) {
      void createWindow()
        .then(() => {
          if (wasVisible) {
            clearQuitTimeout()
            mainWindow?.show()
            mainWindow?.focusOnWebView()
          }
        })
        .catch((error) => mainWindowLogger.error('Failed to recover main window', error))
    }
  })

  window.webContents.on('unresponsive', () => {
    mainWindowLogger.error('Main window unresponsive').catch(() => {})
  })

  // Win32 WM_DISPLAYCHANGE (0x007E)：即使远程桌面与本机分辨率/DPI 完全一致也能捕获显示适配器切换
  if (process.platform === 'win32' && typeof window.hookWindowMessage === 'function') {
    try {
      window.hookWindowMessage(0x007e, () => {
        if (mainWindow !== window || window.isDestroyed()) return
        if (!window.isVisible() || window.isMinimized()) {
          handleSurfaceTransition('wm-displaychange', true)
          return
        }
        // 可见态延迟退出 PreHandleMSG，避免在 WndProc 内同步读取旧显示器几何或重入 SetWindowPos
        setImmediate(() => {
          if (mainWindow === window && !window.isDestroyed()) {
            handleSurfaceTransition('wm-displaychange', true)
          }
        })
      })
    } catch {
      // ignore if unsupported
    }
  }

  window.on('show', () => {
    showDockIcon()
    flushPendingInvalidate(window)
  })

  window.on('restore', () => {
    if (mainWindow === window && needsRecreateOnShow && canRecreateStaleSurface()) {
      needsRecreateOnShow = false
      needsInvalidateOnShow = false
      const restoreMaximized = window.isMaximized() || windowState.isMaximized === true
      setImmediate(() => recreateStaleMainWindow(window, restoreMaximized))
      return
    }
    ensureLiveWindowVisible(window)
    flushPendingInvalidate(window)
  })

  window.on('close', async (event) => {
    saveWindowState(window) // 关窗前兜底（#1954）

    event.preventDefault()
    window.hide()

    const {
      autoQuitWithoutCore = false,
      autoQuitWithoutCoreDelay = 60,
      autoQuitWithoutCoreMode = 'core',
      useDockIcon = true
    } = await getAppConfig()

    // 读配置是异步的，这期间窗口可能已被再次显示或销毁重建，不能再影响新窗口或隐藏 Dock 图标
    if (mainWindow !== window || window.isDestroyed() || window.isVisible()) {
      return
    }

    if (!useDockIcon) {
      hideDockIcon()
    }

    if (autoQuitWithoutCore) {
      scheduleQuitWithoutCore(autoQuitWithoutCoreDelay, autoQuitWithoutCoreMode)
    }
  })

  window.on('closed', () => {
    if (mainWindow === window) {
      mainWindow = null
    }
  })

  // 用 resize/move（Wayland 常不触发 resized/moved），只入内存，落盘留给关窗/退出（#1954）
  window.on('resize', () => updateWindowState(window))
  window.on('move', () => updateWindowState(window))
  window.on('maximize', () => updateWindowState(window, false))
  window.on('unmaximize', () => updateWindowState(window, false))

  window.webContents.setWindowOpenHandler((details) => {
    if (isHttpUrl(details.url)) {
      void shell.openExternal(details.url)
    }
    return { action: 'deny' }
  })
}

function scheduleQuitWithoutCore(
  delaySeconds: number,
  mode: AutoQuitWithoutCoreMode = 'core'
): void {
  clearQuitTimeout()
  quitTimeout = setTimeout(async () => {
    if (mode === 'tray') {
      if (mainWindow && !mainWindow.isVisible()) {
        mainWindow.destroy()
        hideDockIcon()
      }
      return
    }

    await quitWithoutCore()
  }, delaySeconds * 1000)
}

export function clearQuitTimeout(): void {
  if (quitTimeout) {
    clearTimeout(quitTimeout)
    quitTimeout = null
  }
}

export function triggerMainWindow(force?: boolean): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    showMainWindow()
    return
  }

  getAppConfig()
    .then(({ triggerMainWindowBehavior = 'toggle' }) => {
      if (force === true || triggerMainWindowBehavior === 'toggle') {
        if (mainWindow?.isVisible() && !mainWindow.isMinimized()) {
          closeMainWindow()
        } else {
          showMainWindow()
        }
      } else {
        showMainWindow()
      }
    })
    .catch(showMainWindow)
}

export function showMainWindow(): void {
  clearQuitTimeout()

  if (createWindowPromise) {
    void createWindowPromise
      .then(() => {
        clearQuitTimeout()
        if (mainWindow && !mainWindow.isDestroyed()) {
          revealMainWindow(mainWindow)
        }
      })
      .catch((error) => mainWindowLogger.error('Failed to show main window', error))
    return
  }

  if (mainWindow && !mainWindow.isDestroyed()) {
    const isHiddenOrMinimized = !mainWindow.isVisible() || mainWindow.isMinimized()
    if (needsRecreateOnShow && isHiddenOrMinimized && canRecreateStaleSurface()) {
      needsRecreateOnShow = false
      needsInvalidateOnShow = false
      recreateStaleMainWindow(mainWindow, windowState.isMaximized === true)
      return
    }

    if (needsRecreateOnShow) {
      needsRecreateOnShow = false
      needsInvalidateOnShow = true
    }
    // 兜底：renderer 已崩溃但 render-process-gone 尚未触发时，先 reload 再显示，避免白屏
    if (mainWindow.webContents.isCrashed()) {
      mainWindow.webContents.reload()
    }
    revealMainWindow(mainWindow)
    return
  }

  // createWindow 重试耗尽后会 throw，缺 catch 会变成主进程未捕获异常弹窗。
  void createWindow()
    .then(() => {
      clearQuitTimeout()
      if (mainWindow && !mainWindow.isDestroyed()) {
        revealMainWindow(mainWindow)
      }
    })
    .catch((error) => mainWindowLogger.error('Failed to show main window', error))
}

export function closeMainWindow(): void {
  mainWindow?.close()
}

// 退出兜底：硬退出（app.exit）不触发窗口 close（#1954）。
export function saveMainWindowState(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    saveWindowState(mainWindow)
  }
}
