import { join } from 'path'
import { readFileSync } from 'fs'
import {
  app,
  BrowserWindow,
  Menu,
  nativeTheme,
  powerMonitor,
  screen,
  shell,
  type IpcMainEvent
} from 'electron'
import { is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { getAppConfig } from './config'
import { quitWithoutCore } from './core/manager'
import { hideDockIcon, showDockIcon } from './resolve/tray'
import { dataDir } from './utils/dirs'
import { mainWindowLogger } from './utils/logger'
import { atomicWriteFileSync } from './utils/safeFile'
import { isHttpUrl } from './utils/url'

export interface WindowState {
  width: number
  height: number
  x?: number
  y?: number
  isMaximized?: boolean
}

export type SurfaceSuspectReason =
  'gpu-process-gone' | 'unlock-screen' | 'system-resume' | 'display-changed'

export type WindowHealthReportStatus = 'healthy' | 'empty-root' | 'raf-stalled' | 'skipped-hidden'

export interface WindowHealthReportPayload {
  probeId: number
  status: WindowHealthReportStatus
  hasRootContent: boolean
}

type WindowHealthOutcome = WindowHealthReportStatus | 'ipc-timeout'
type AutoQuitWithoutCoreMode = NonNullable<IAppConfig['autoQuitWithoutCoreMode']>

const MIN_WINDOW_WIDTH = 800
const MIN_WINDOW_HEIGHT = 600
const TITLE_BAR_HEIGHT = 47
const MIN_VISIBLE_OVERLAP_X = 120
const MIN_VISIBLE_OVERLAP_Y = 80
const MIN_TITLE_BAR_OVERLAP_Y = 32

const ERR_ABORTED = -3
const MAX_MAIN_FRAME_LOAD_RETRIES = 3
const MAIN_FRAME_RETRY_BASE_DELAY_MS = 300

const DISPLAY_CHANGE_DEBOUNCE_MS = 200
const HEALTH_PROBE_TIMEOUT_MS = 1500
const MAIN_FRAME_LOAD_WAIT_TIMEOUT_MS = 5000
const HEALTH_PROBE_POST_LOAD_DELAY_MS = 50
const L1_REPROBE_DELAY_MS = 350
const L2_REPROBE_DELAY_MS = 250

// 主窗口 renderer 崩溃与 L3 表面重建的滑动窗限流，避免循环无限重建
const MAIN_WINDOW_CRASH_WINDOW = 60 * 1000
const MAIN_WINDOW_MAX_CRASH_RECOVERIES = 3
const SURFACE_REBUILD_WINDOW_MS = 60 * 1000
const MAX_SURFACE_REBUILDS = 3

// 内存态，最大化期间保留上次普通尺寸（#1954）。
let windowState: WindowState = { width: MIN_WINDOW_WIDTH, height: MIN_WINDOW_HEIGHT }

export let mainWindow: BrowserWindow | null = null
let quitTimeout: NodeJS.Timeout | null = null
let createWindowPromise: Promise<void> | null = null
let reloadWindowPromise: Promise<void> | null = null
let reloadWindowTarget: BrowserWindow | null = null
let initialRendererReady = false
let showRequested = false
let pendingMaximize = false

let currentWindowUsesFrame = false
let defaultTitleBarOverlay: Electron.TitleBarOverlayOptions | null = null
let lastTitleBarOverlay: Electron.TitleBarOverlayOptions | null = null

let isScreenLocked = false
let surfaceSuspectReason: SurfaceSuspectReason | null = null
let recoveryStage: 0 | 1 | 2 = 0
let gpuProcessGoneSeen = false
let gpuStallCount = 0
let nextProbeId = 0

let mainWindowCrashTimestamps: number[] = []
let surfaceRebuildTimestamps: number[] = []
let displayChangeDebounceTimer: NodeJS.Timeout | null = null
let systemWindowMonitorsRegistered = false
let cleanupSystemWindowMonitors: (() => void) | null = null

interface ActiveHealthProbe {
  probeId: number | null
  window: BrowserWindow
  reason: string
  loadWaitDeadline: number | null
  delayTimer: NodeJS.Timeout | null
  timeoutTimer: NodeJS.Timeout | null
  finishLoadListener: (() => void) | null
}

let activeProbe: ActiveHealthProbe | null = null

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
  return { width: MIN_WINDOW_WIDTH, height: MIN_WINDOW_HEIGHT }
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

function getDisplayWorkArea(display: Electron.Display): Electron.Rectangle {
  const { workArea, bounds } = display
  return workArea && workArea.width > 0 && workArea.height > 0 ? workArea : bounds
}

export function clampSize(val: number, min: number, max: number): number {
  return max > 0 ? Math.min(Math.max(val, Math.min(min, max)), max) : Math.max(val, min)
}

function buildWindowStateResult(
  width: number,
  height: number,
  isMaximized: boolean | undefined,
  coords?: { x: number; y: number }
): WindowState {
  const result: WindowState = { width, height }
  if (coords) {
    result.x = coords.x
    result.y = coords.y
  }
  if (isMaximized !== undefined) {
    result.isMaximized = isMaximized
  }
  return result
}

export function ensureVisibleOnScreen(
  state: WindowState,
  displays?: Electron.Display[],
  primaryDisplay?: Electron.Display
): WindowState {
  const resolvedDisplays = displays ?? screen.getAllDisplays()
  if (resolvedDisplays.length === 0) return state

  let resolvedPrimary = primaryDisplay
  if (!resolvedPrimary) {
    try {
      resolvedPrimary = screen.getPrimaryDisplay()
    } catch {
      resolvedPrimary = undefined
    }
  }
  const fallbackDisplay = resolvedPrimary ?? resolvedDisplays[0]
  const primaryWa = getDisplayWorkArea(fallbackDisplay)
  const fallbackWidth = clampSize(state.width, MIN_WINDOW_WIDTH, primaryWa.width)
  const fallbackHeight = clampSize(state.height, MIN_WINDOW_HEIGHT, primaryWa.height)

  const { x, y } = state
  if (x === undefined || y === undefined) {
    return buildWindowStateResult(fallbackWidth, fallbackHeight, state.isMaximized)
  }

  let bestMatch: {
    wa: Electron.Rectangle
    clampedWidth: number
    clampedHeight: number
    overlapX: number
    overlapY: number
    area: number
  } | null = null

  for (const display of resolvedDisplays) {
    const wa = getDisplayWorkArea(display)
    const clampedWidth = clampSize(state.width, MIN_WINDOW_WIDTH, wa.width)
    const clampedHeight = clampSize(state.height, MIN_WINDOW_HEIGHT, wa.height)
    const overlapX = Math.max(0, Math.min(x + clampedWidth, wa.x + wa.width) - Math.max(x, wa.x))
    const overlapY = Math.max(0, Math.min(y + clampedHeight, wa.y + wa.height) - Math.max(y, wa.y))
    const area = overlapX * overlapY

    if (area > 0 && (!bestMatch || area > bestMatch.area)) {
      bestMatch = { wa, clampedWidth, clampedHeight, overlapX, overlapY, area }
    }
  }

  if (!bestMatch) {
    return buildWindowStateResult(fallbackWidth, fallbackHeight, state.isMaximized)
  }

  const { wa, clampedWidth, clampedHeight, overlapX, overlapY } = bestMatch
  const minOverlapX = Math.min(MIN_VISIBLE_OVERLAP_X, clampedWidth)
  const minOverlapY = Math.min(MIN_VISIBLE_OVERLAP_Y, clampedHeight)
  const titleBandHeight = Math.min(TITLE_BAR_HEIGHT, clampedHeight)
  const minTitleOverlapY = Math.min(MIN_TITLE_BAR_OVERLAP_Y, titleBandHeight)
  const titleOverlapX = overlapX
  const titleOverlapY = Math.max(
    0,
    Math.min(y + titleBandHeight, wa.y + wa.height) - Math.max(y, wa.y)
  )

  const isBodyVisible = overlapX >= minOverlapX && overlapY >= minOverlapY
  const isTitleDraggable = titleOverlapX >= minOverlapX && titleOverlapY >= minTitleOverlapY

  if (!isBodyVisible || !isTitleDraggable) {
    return buildWindowStateResult(fallbackWidth, fallbackHeight, state.isMaximized)
  }

  const sizeShrunk = clampedWidth < state.width || clampedHeight < state.height
  const topOutOfInteractiveRange = y < wa.y - (TITLE_BAR_HEIGHT - MIN_TITLE_BAR_OVERLAP_Y)

  if (sizeShrunk || topOutOfInteractiveRange) {
    const maxX = Math.max(wa.x, wa.x + wa.width - clampedWidth)
    const maxY = Math.max(wa.y, wa.y + wa.height - clampedHeight)
    const nextX = Math.min(Math.max(x, wa.x), maxX)
    const nextY = Math.min(Math.max(y, wa.y), maxY)
    return buildWindowStateResult(clampedWidth, clampedHeight, state.isMaximized, {
      x: nextX,
      y: nextY
    })
  }

  return buildWindowStateResult(clampedWidth, clampedHeight, state.isMaximized, { x, y })
}

export function reconcileWindowBounds(window: BrowserWindow): void {
  if (window.isDestroyed() || !isNormalWindow(window)) return
  try {
    const current = window.getContentBounds()
    const next = ensureVisibleOnScreen({
      width: current.width,
      height: current.height,
      x: current.x,
      y: current.y
    })
    if (next.x === undefined || next.y === undefined) {
      window.setContentSize(next.width, next.height)
      window.center()
      return
    }
    if (
      next.x !== current.x ||
      next.y !== current.y ||
      next.width !== current.width ||
      next.height !== current.height
    ) {
      window.setContentBounds({
        x: next.x,
        y: next.y,
        width: next.width,
        height: next.height
      })
    }
  } catch (error) {
    void mainWindowLogger.warn('Failed to reconcile main window bounds', error)
  }
}

export function applyMainWindowTitleBarOverlay(overlay: Electron.TitleBarOverlayOptions): void {
  lastTitleBarOverlay = { ...overlay }
  if (
    !currentWindowUsesFrame &&
    mainWindow &&
    !mainWindow.isDestroyed() &&
    typeof mainWindow.setTitleBarOverlay === 'function'
  ) {
    try {
      mainWindow.setTitleBarOverlay(overlay)
    } catch {
      // ignore framed window or destroy race
    }
  }
}

export function nudgeWindowCompositor(window: BrowserWindow): void {
  if (window.isDestroyed()) return
  try {
    if (
      !window.webContents.isDestroyed?.() &&
      typeof window.webContents.invalidate === 'function'
    ) {
      window.webContents.invalidate()
    }
  } catch {
    // ignore webContents destroy race
  }

  const overlayToReplay = lastTitleBarOverlay ?? defaultTitleBarOverlay
  if (
    process.platform === 'win32' &&
    !currentWindowUsesFrame &&
    overlayToReplay &&
    typeof window.setTitleBarOverlay === 'function'
  ) {
    try {
      window.setTitleBarOverlay(overlayToReplay)
    } catch {
      // ignore framed window or destroy race
    }
  }
}

function canProbeWindow(window: BrowserWindow): boolean {
  if (isScreenLocked) return false
  if (window.isDestroyed() || !window.isVisible() || window.isMinimized()) return false
  if (window.webContents.isDestroyed?.() || window.webContents.isCrashed?.()) return false
  return true
}

export function cancelActiveHealthProbe(): void {
  if (!activeProbe) return
  const current = activeProbe
  activeProbe = null
  if (current.delayTimer) {
    clearTimeout(current.delayTimer)
  }
  if (current.timeoutTimer) {
    clearTimeout(current.timeoutTimer)
  }
  if (
    current.finishLoadListener &&
    !current.window.isDestroyed() &&
    !current.window.webContents.isDestroyed?.()
  ) {
    if (typeof current.window.webContents.off === 'function') {
      current.window.webContents.off('did-finish-load', current.finishLoadListener)
    } else if (typeof current.window.webContents.removeListener === 'function') {
      current.window.webContents.removeListener('did-finish-load', current.finishLoadListener)
    }
  }
}

function isWindowHealthReportPayload(value: unknown): value is WindowHealthReportPayload {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    typeof record.probeId === 'number' &&
    Number.isInteger(record.probeId) &&
    record.probeId > 0 &&
    (record.status === 'healthy' ||
      record.status === 'empty-root' ||
      record.status === 'raf-stalled' ||
      record.status === 'skipped-hidden') &&
    typeof record.hasRootContent === 'boolean'
  )
}

export function markSurfaceSuspect(reason: SurfaceSuspectReason): void {
  if (reason === 'gpu-process-gone') {
    gpuProcessGoneSeen = true
    surfaceSuspectReason = 'gpu-process-gone'
    return
  }
  if (surfaceSuspectReason !== 'gpu-process-gone') {
    surfaceSuspectReason = reason
  }
}

function clearDisplayChangeDebounce(): void {
  if (displayChangeDebounceTimer) {
    clearTimeout(displayChangeDebounceTimer)
    displayChangeDebounceTimer = null
  }
}

function handleDisplaySurfaceChanged(): void {
  markSurfaceSuspect('display-changed')
  clearDisplayChangeDebounce()
  displayChangeDebounceTimer = setTimeout(() => {
    displayChangeDebounceTimer = null
    if (!mainWindow || !canProbeWindow(mainWindow)) return
    reconcileWindowBounds(mainWindow)
    nudgeWindowCompositor(mainWindow)
    scheduleWindowHealthProbe(mainWindow, 'display-changed')
  }, DISPLAY_CHANGE_DEBOUNCE_MS)
}

export function registerSystemWindowMonitors(): void {
  if (systemWindowMonitorsRegistered) return
  systemWindowMonitorsRegistered = true

  const onChildProcessGone = (_event: Electron.Event, details: Electron.Details): void => {
    if (details.type !== 'GPU') return
    void mainWindowLogger.warn('GPU process gone', details.reason)
    markSurfaceSuspect('gpu-process-gone')
    if (mainWindow && canProbeWindow(mainWindow)) {
      nudgeWindowCompositor(mainWindow)
      scheduleWindowHealthProbe(mainWindow, 'gpu-process-gone')
    }
  }

  const onLockScreen = (): void => {
    isScreenLocked = true
    clearDisplayChangeDebounce()
    cancelActiveHealthProbe()
  }

  const onUnlockScreen = (): void => {
    isScreenLocked = false
    markSurfaceSuspect('unlock-screen')
    if (mainWindow && canProbeWindow(mainWindow)) {
      nudgeWindowCompositor(mainWindow)
      scheduleWindowHealthProbe(mainWindow, 'unlock-screen')
    }
  }

  const onSystemResume = (): void => {
    isScreenLocked = false
    markSurfaceSuspect('system-resume')
    if (mainWindow && canProbeWindow(mainWindow)) {
      nudgeWindowCompositor(mainWindow)
      scheduleWindowHealthProbe(mainWindow, 'system-resume')
    }
  }

  const onDisplayAddedOrRemoved = (): void => {
    handleDisplaySurfaceChanged()
  }

  const onDisplayMetricsChanged = (
    _event: Electron.Event,
    _display: Electron.Display,
    changedMetrics: string[]
  ): void => {
    const hasPrimarySurfaceChange =
      !Array.isArray(changedMetrics) ||
      changedMetrics.length === 0 ||
      changedMetrics.some(
        (metric) => metric === 'bounds' || metric === 'scaleFactor' || metric === 'rotation'
      )
    if (!hasPrimarySurfaceChange) return
    handleDisplaySurfaceChanged()
  }

  const onNativeThemeUpdated = (): void => {
    if (
      mainWindow &&
      !mainWindow.isDestroyed() &&
      typeof mainWindow.setBackgroundColor === 'function'
    ) {
      mainWindow.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#000000' : '#ffffff')
    }
  }

  app?.on?.('child-process-gone', onChildProcessGone)
  powerMonitor?.on?.('lock-screen', onLockScreen)
  powerMonitor?.on?.('unlock-screen', onUnlockScreen)
  powerMonitor?.on?.('resume', onSystemResume)
  screen?.on?.('display-added', onDisplayAddedOrRemoved)
  screen?.on?.('display-removed', onDisplayAddedOrRemoved)
  screen?.on?.('display-metrics-changed', onDisplayMetricsChanged)
  nativeTheme?.on?.('updated', onNativeThemeUpdated)

  cleanupSystemWindowMonitors = (): void => {
    app?.removeListener?.('child-process-gone', onChildProcessGone)
    powerMonitor?.removeListener?.('lock-screen', onLockScreen)
    powerMonitor?.removeListener?.('unlock-screen', onUnlockScreen)
    powerMonitor?.removeListener?.('resume', onSystemResume)
    screen?.removeListener?.('display-added', onDisplayAddedOrRemoved)
    screen?.removeListener?.('display-removed', onDisplayAddedOrRemoved)
    screen?.removeListener?.('display-metrics-changed', onDisplayMetricsChanged)
    nativeTheme?.removeListener?.('updated', onNativeThemeUpdated)
  }
}

export function scheduleWindowHealthProbe(
  window: BrowserWindow,
  reason = 'window-show',
  delayMs = 0
): void {
  cancelActiveHealthProbe()
  if (!canProbeWindow(window)) return

  const probe: ActiveHealthProbe = {
    probeId: null,
    window,
    reason,
    loadWaitDeadline: null,
    delayTimer: null,
    timeoutTimer: null,
    finishLoadListener: null
  }
  activeProbe = probe

  const detachFinishLoadListener = (): void => {
    if (!probe.finishLoadListener) return
    const listener = probe.finishLoadListener
    probe.finishLoadListener = null
    if (!window.isDestroyed() && !window.webContents.isDestroyed?.()) {
      if (typeof window.webContents.off === 'function') {
        window.webContents.off('did-finish-load', listener)
      } else if (typeof window.webContents.removeListener === 'function') {
        window.webContents.removeListener('did-finish-load', listener)
      }
    }
  }

  const waitForMainFrameLoadBeforeProbe = (): void => {
    if (activeProbe !== probe) return
    if (!canProbeWindow(window)) {
      cancelActiveHealthProbe()
      return
    }

    const now = Date.now()
    if (probe.loadWaitDeadline === null) {
      probe.loadWaitDeadline = now + MAIN_FRAME_LOAD_WAIT_TIMEOUT_MS
    }
    const remainingMs = probe.loadWaitDeadline - now
    if (remainingMs <= 0) {
      cancelActiveHealthProbe()
      if (!canProbeWindow(window)) return
      handleWindowHealthOutcome(window, 'ipc-timeout', false, probe.reason)
      return
    }

    detachFinishLoadListener()
    if (probe.timeoutTimer) {
      clearTimeout(probe.timeoutTimer)
      probe.timeoutTimer = null
    }

    const onFinishLoad = (): void => {
      if (activeProbe !== probe) return
      detachFinishLoadListener()
      if (probe.timeoutTimer) {
        clearTimeout(probe.timeoutTimer)
        probe.timeoutTimer = null
      }
      probe.delayTimer = setTimeout(dispatchProbe, HEALTH_PROBE_POST_LOAD_DELAY_MS)
    }

    probe.finishLoadListener = onFinishLoad
    window.webContents.on('did-finish-load', onFinishLoad)
    probe.timeoutTimer = setTimeout(() => {
      if (activeProbe !== probe) return
      probe.timeoutTimer = null
      detachFinishLoadListener()
      if (!canProbeWindow(window)) {
        cancelActiveHealthProbe()
        return
      }
      if (!window.webContents.isLoadingMainFrame?.()) {
        dispatchProbe()
        return
      }
      activeProbe = null
      handleWindowHealthOutcome(window, 'ipc-timeout', false, probe.reason)
    }, remainingMs)
  }

  const dispatchProbe = (): void => {
    if (activeProbe !== probe) return
    probe.delayTimer = null
    if (!canProbeWindow(window)) {
      cancelActiveHealthProbe()
      return
    }

    if (window.webContents.isLoadingMainFrame?.()) {
      waitForMainFrameLoadBeforeProbe()
      return
    }

    probe.loadWaitDeadline = null
    const probeId = ++nextProbeId
    probe.probeId = probeId
    probe.timeoutTimer = setTimeout(() => {
      if (activeProbe !== probe) return
      probe.timeoutTimer = null
      if (!canProbeWindow(window)) {
        cancelActiveHealthProbe()
        return
      }
      if (window.webContents.isLoadingMainFrame?.()) {
        probe.probeId = null
        waitForMainFrameLoadBeforeProbe()
        return
      }
      activeProbe = null
      handleWindowHealthOutcome(window, 'ipc-timeout', false, probe.reason)
    }, HEALTH_PROBE_TIMEOUT_MS)

    try {
      window.webContents.send('mainWindowHealthProbe', { probeId })
    } catch {
      cancelActiveHealthProbe()
    }
  }

  if (delayMs > 0) {
    probe.delayTimer = setTimeout(dispatchProbe, delayMs)
  } else {
    dispatchProbe()
  }
}

// 窗口在 renderer 首屏内容（路由 + 侧边栏）就绪后再显示，避免 lazy chunk 未加载完就展示空白主区。
function waitForInitialContent(window: BrowserWindow): Promise<void> {
  let resolvePromise: (() => void) | null = null
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve
  })
  const { webContents } = window
  let finished = false
  const finish = (): void => {
    if (finished) return
    finished = true
    clearTimeout(timeout)
    if (typeof webContents.off === 'function') {
      webContents.off('ipc-message', onIpcMessage)
    } else if (typeof webContents.removeListener === 'function') {
      webContents.removeListener('ipc-message', onIpcMessage)
    }
    if (typeof window.off === 'function') {
      window.off('closed', onClosed)
    } else if (typeof window.removeListener === 'function') {
      window.removeListener('closed', onClosed)
    }
    resolvePromise?.()
  }
  const onIpcMessage = (_event: IpcMainEvent, channel: string): void => {
    if (channel === 'rendererFirstContentReady') finish()
  }
  const onClosed = (): void => finish()
  // 内容就绪信号的兜底超时，避免 renderer 异常时窗口永不显示。
  const timeout = setTimeout(finish, 5000)
  webContents.on('ipc-message', onIpcMessage)
  if (typeof window.once === 'function') {
    window.once('closed', onClosed)
  } else {
    window.on('closed', onClosed)
  }
  return promise
}

function reloadMainWindow(window: BrowserWindow, trigger: string): Promise<void> {
  if (window.isDestroyed() || window.webContents.isDestroyed?.()) {
    return Promise.resolve()
  }
  if (reloadWindowPromise && reloadWindowTarget === window) {
    return reloadWindowPromise
  }

  cancelActiveHealthProbe()
  const initialContentPromise = waitForInitialContent(window)
  try {
    window.webContents.reload()
  } catch (error) {
    void mainWindowLogger.warn(`Failed to reload main window (${trigger})`, error)
  }

  reloadWindowTarget = window
  reloadWindowPromise = initialContentPromise.finally(() => {
    if (reloadWindowTarget === window) {
      reloadWindowTarget = null
      reloadWindowPromise = null
    }
  })
  return reloadWindowPromise
}

function handleWindowHealthOutcome(
  window: BrowserWindow,
  outcome: WindowHealthOutcome,
  hasRootContent: boolean,
  reason: string
): void {
  if (mainWindow !== window || !canProbeWindow(window)) return

  if (outcome === 'skipped-hidden') {
    return
  }

  if (outcome === 'healthy') {
    if (recoveryStage > 0) {
      void mainWindowLogger.info(
        `Main window surface recovered at stage L${recoveryStage} (reason: ${reason})`
      )
    }
    surfaceSuspectReason = null
    recoveryStage = 0
    return
  }

  const isRepeatedGpuStall = gpuProcessGoneSeen && gpuStallCount >= 1
  if (recoveryStage === 0 && outcome === 'raf-stalled' && hasRootContent && !isRepeatedGpuStall) {
    if (gpuProcessGoneSeen) {
      gpuStallCount += 1
    }
    recoveryStage = 1
    void mainWindowLogger.warn(
      `Main window health probe reported raf-stalled (reason: ${reason}), attempting L1 compositor nudge`
    )
    nudgeWindowCompositor(window)
    scheduleWindowHealthProbe(window, 'l1-verify', L1_REPROBE_DELAY_MS)
    return
  }

  if (recoveryStage < 2) {
    recoveryStage = 2
    gpuProcessGoneSeen = false
    gpuStallCount = 0
    void mainWindowLogger.warn(
      `Main window health probe failed (${outcome}, reason: ${reason}), attempting L2 gated reload`
    )
    void reloadMainWindow(window, `l2-${outcome}`)
      .then(() => {
        if (mainWindow === window && canProbeWindow(window)) {
          scheduleWindowHealthProbe(window, 'l2-verify', L2_REPROBE_DELAY_MS)
        }
      })
      .catch((error) => mainWindowLogger.error('Failed during L2 main window reload', error))
    return
  }

  const now = Date.now()
  surfaceRebuildTimestamps = surfaceRebuildTimestamps.filter(
    (timestamp) => now - timestamp < SURFACE_REBUILD_WINDOW_MS
  )
  if (surfaceRebuildTimestamps.length >= MAX_SURFACE_REBUILDS) {
    void mainWindowLogger.error(
      `Main window surface rebuild exceeded ${MAX_SURFACE_REBUILDS} times within ${SURFACE_REBUILD_WINDOW_MS}ms, stop L3 auto-recovery`
    )
    return
  }
  surfaceRebuildTimestamps.push(now)

  void mainWindowLogger.warn(
    `Main window health probe still unhealthy after L2 (${outcome}, reason: ${reason}), escalating to L3 window rebuild`
  )
  cancelActiveHealthProbe()
  saveWindowState(window)
  const wasVisible = window.isVisible() && !window.isMinimized()
  mainWindow = null
  recoveryStage = 0
  surfaceSuspectReason = null
  gpuProcessGoneSeen = false
  gpuStallCount = 0
  window.destroy()

  if (wasVisible) {
    showRequested = true
    void createWindow()
      .then(() => {
        if (showRequested && mainWindow && !mainWindow.isDestroyed()) {
          presentMainWindow(mainWindow)
        }
      })
      .catch((error) =>
        mainWindowLogger.error('Failed to rebuild main window during L3 recovery', error)
      )
  }
}

function presentMainWindow(window: BrowserWindow): void {
  if (window.isDestroyed()) return
  clearQuitTimeout()

  if (window.webContents.isCrashed?.()) {
    showRequested = true
    void reloadMainWindow(window, 'renderer-crashed-on-show')
      .then(() => {
        if (
          showRequested &&
          mainWindow === window &&
          !window.isDestroyed() &&
          !window.webContents.isCrashed?.()
        ) {
          presentMainWindow(window)
        }
      })
      .catch((error) => mainWindowLogger.error('Failed to reload crashed main window', error))
    return
  }

  if (reloadWindowPromise && reloadWindowTarget === window && !window.isVisible()) {
    showRequested = true
    void reloadWindowPromise
      .then(() => {
        if (showRequested && mainWindow === window && !window.isDestroyed()) {
          presentMainWindow(window)
        }
      })
      .catch((error) => mainWindowLogger.error('Failed to show main window after reload', error))
    return
  }

  if (window.isMinimized()) {
    window.restore()
  }

  if (pendingMaximize) {
    pendingMaximize = false
    window.maximize()
  } else {
    reconcileWindowBounds(window)
  }

  showRequested = false
  window.show()
  window.focusOnWebView()

  if (surfaceSuspectReason) {
    nudgeWindowCompositor(window)
  }
  scheduleWindowHealthProbe(window, surfaceSuspectReason ?? 'window-show')
}

export async function createWindow(): Promise<void> {
  registerSystemWindowMonitors()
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
    autoQuitWithoutCoreMode = 'core',
    appTheme = 'system'
  } = await getAppConfig()

  const normalizedTheme: AppTheme =
    appTheme === 'light' || appTheme === 'dark' || appTheme === 'system' ? appTheme : 'system'
  if (nativeTheme) {
    nativeTheme.themeSource = normalizedTheme
  }
  const isDark =
    normalizedTheme === 'dark' ||
    (normalizedTheme === 'system' && Boolean(nativeTheme?.shouldUseDarkColors))
  const backgroundColor = isDark ? '#000000' : '#ffffff'
  const initialOverlay: Electron.TitleBarOverlayOptions = {
    height: TITLE_BAR_HEIGHT,
    color: backgroundColor,
    symbolColor: isDark ? '#ecedee' : '#11181c'
  }

  currentWindowUsesFrame = useWindowFrame
  defaultTitleBarOverlay = useWindowFrame ? null : initialOverlay

  windowState = ensureVisibleOnScreen(loadWindowState())
  const savedState = windowState

  Menu.setApplicationMenu(null)
  mainWindow = new BrowserWindow({
    minWidth: Math.min(MIN_WINDOW_WIDTH, savedState.width),
    minHeight: Math.min(MIN_WINDOW_HEIGHT, savedState.height),
    width: savedState.width,
    height: savedState.height,
    x: savedState.x,
    y: savedState.y,
    show: false,
    backgroundColor,
    frame: useWindowFrame,
    fullscreenable: false,
    titleBarStyle: useWindowFrame ? 'default' : 'hidden',
    titleBarOverlay: useWindowFrame ? false : initialOverlay,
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

  pendingMaximize = Boolean(savedState.isMaximized)

  setupWindowEvents(mainWindow)

  if (is.dev) {
    mainWindow.webContents.openDevTools()
  }

  const initialContentPromise = waitForInitialContent(mainWindow)

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    void mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  await initialContentPromise
  if (!mainWindow || mainWindow.isDestroyed()) return

  const shouldShowNow = (!initialRendererReady && (!silentStart || is.dev)) || showRequested
  if (autoQuitWithoutCore && !shouldShowNow && !mainWindow.isVisible()) {
    scheduleQuitWithoutCore(autoQuitWithoutCoreDelay, autoQuitWithoutCoreMode)
  }

  // 首次非静默启动（或开发模式）及存在挂起展示请求时统一展示
  if (shouldShowNow) {
    presentMainWindow(mainWindow)
  }
}

function setupWindowEvents(window: BrowserWindow): void {
  let loadRetryAttempt = 0
  let loadRetryTimer: NodeJS.Timeout | null = null

  const clearLoadRetryTimer = (): void => {
    if (loadRetryTimer) {
      clearTimeout(loadRetryTimer)
      loadRetryTimer = null
    }
  }

  window.webContents.on('did-finish-load', () => {
    clearLoadRetryTimer()
    loadRetryAttempt = 0
  })

  window.webContents.on(
    'did-fail-load',
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === ERR_ABORTED) return
      if (window.isDestroyed() || window.webContents.isDestroyed?.()) return

      if (loadRetryAttempt >= MAX_MAIN_FRAME_LOAD_RETRIES) {
        void mainWindowLogger.warn(
          `Main window main-frame load failed (${errorCode}: ${errorDescription}) for ${validatedURL}, max retries (${MAX_MAIN_FRAME_LOAD_RETRIES}) reached`
        )
        return
      }

      loadRetryAttempt += 1
      const attempt = loadRetryAttempt
      const delayMs = MAIN_FRAME_RETRY_BASE_DELAY_MS * attempt
      void mainWindowLogger.warn(
        `Main window main-frame load failed (${errorCode}: ${errorDescription}) for ${validatedURL}, retrying (${attempt}/${MAX_MAIN_FRAME_LOAD_RETRIES}) in ${delayMs}ms`
      )
      clearLoadRetryTimer()
      loadRetryTimer = setTimeout(() => {
        loadRetryTimer = null
        if (!window.isDestroyed() && !window.webContents.isDestroyed?.()) {
          window.webContents.reload()
        }
      }, delayMs)
    }
  )

  window.webContents.on(
    'ipc-message',
    (_event: IpcMainEvent, channel: string, payload: unknown) => {
      if (channel !== 'mainWindowHealthReport') return
      if (!isWindowHealthReportPayload(payload)) return
      if (
        !activeProbe ||
        activeProbe.window !== window ||
        activeProbe.probeId !== payload.probeId
      ) {
        return
      }
      const reason = activeProbe.reason
      cancelActiveHealthProbe()
      handleWindowHealthOutcome(window, payload.status, payload.hasRootContent, reason)
    }
  )

  // renderer 崩溃时外壳仍在（isDestroyed() 为 false）、did-fail-load 不触发，会白屏；销毁并按需重建
  window.webContents.on('render-process-gone', (_event, details) => {
    mainWindowLogger.error('Main window render process gone', details.reason).catch(() => {})

    if (mainWindow !== window || window.isDestroyed()) return

    clearLoadRetryTimer()
    cancelActiveHealthProbe()
    saveWindowState(window)
    const wasVisible = window.isVisible() && !window.isMinimized()
    const shouldPresentAfterRebuild = wasVisible || showRequested

    mainWindow = null
    recoveryStage = 0
    surfaceSuspectReason = null
    gpuProcessGoneSeen = false
    gpuStallCount = 0
    window.destroy()

    const now = Date.now()
    mainWindowCrashTimestamps = mainWindowCrashTimestamps.filter(
      (timestamp) => now - timestamp < MAIN_WINDOW_CRASH_WINDOW
    )
    mainWindowCrashTimestamps.push(now)

    if (mainWindowCrashTimestamps.length > MAIN_WINDOW_MAX_CRASH_RECOVERIES) {
      showRequested = false
      mainWindowLogger
        .error(
          `Main window renderer crashed ${mainWindowCrashTimestamps.length} times within ${MAIN_WINDOW_CRASH_WINDOW}ms, stop auto-recovery`
        )
        .catch(() => {})
      return
    }

    // 可见或存在挂起展示请求时立即重建，否则留待下次 showMainWindow()，避免后台崩溃突然弹窗
    if (shouldPresentAfterRebuild || !initialRendererReady) {
      if (shouldPresentAfterRebuild) {
        showRequested = true
      }
      void createWindow()
        .then(() => {
          if (
            shouldPresentAfterRebuild &&
            showRequested &&
            mainWindow &&
            !mainWindow.isDestroyed()
          ) {
            presentMainWindow(mainWindow)
          }
        })
        .catch((error) => mainWindowLogger.error('Failed to recover main window', error))
    }
  })

  window.webContents.on('unresponsive', () => {
    mainWindowLogger.error('Main window unresponsive').catch(() => {})
  })

  window.on('show', () => {
    showDockIcon()
  })

  window.on('hide', () => {
    if (activeProbe?.window === window) {
      cancelActiveHealthProbe()
    }
  })

  window.on('minimize', () => {
    if (activeProbe?.window === window) {
      cancelActiveHealthProbe()
    }
  })

  window.on('close', async (event) => {
    showRequested = false
    if (activeProbe?.window === window) {
      cancelActiveHealthProbe()
    }
    saveWindowState(window) // 关窗前兜底（#1954）

    event.preventDefault()
    window.hide()

    const {
      autoQuitWithoutCore = false,
      autoQuitWithoutCoreDelay = 60,
      autoQuitWithoutCoreMode = 'core',
      useDockIcon = true
    } = await getAppConfig()

    // 读配置是异步的，这期间窗口可能已被再次显示（快速点击托盘），此时不能再隐藏 Dock 图标或安排退出
    if (!useDockIcon && !window.isDestroyed() && !window.isVisible() && !showRequested) {
      hideDockIcon()
    }

    if (autoQuitWithoutCore && !window.isDestroyed() && !window.isVisible() && !showRequested) {
      scheduleQuitWithoutCore(autoQuitWithoutCoreDelay, autoQuitWithoutCoreMode)
    }
  })

  window.on('closed', () => {
    clearLoadRetryTimer()
    if (activeProbe?.window === window) {
      cancelActiveHealthProbe()
    }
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
  if (
    !mainWindow ||
    mainWindow.isDestroyed() ||
    (createWindowPromise && (!mainWindow.isVisible() || mainWindow.isMinimized()))
  ) {
    showMainWindow()
    return
  }

  getAppConfig()
    .then(({ triggerMainWindowBehavior = 'toggle' }) => {
      if (force === true || triggerMainWindowBehavior === 'toggle') {
        if (
          mainWindow &&
          !mainWindow.isDestroyed() &&
          mainWindow.isVisible() &&
          !mainWindow.isMinimized()
        ) {
          closeMainWindow()
        } else {
          showMainWindow()
        }
      } else {
        showMainWindow()
      }
    })
    .catch(() => showMainWindow())
}

export function showMainWindow(): void {
  showRequested = true
  clearQuitTimeout()

  if (createWindowPromise) {
    void createWindowPromise
      .then(() => {
        if (showRequested && mainWindow && !mainWindow.isDestroyed()) {
          presentMainWindow(mainWindow)
        }
      })
      .catch((error) => mainWindowLogger.error('Failed to show main window', error))
    return
  }

  if (mainWindow && !mainWindow.isDestroyed()) {
    presentMainWindow(mainWindow)
    return
  }

  // createWindow 重试耗尽后会 throw，缺 catch 会变成主进程未捕获异常弹窗。
  void createWindow()
    .then(() => {
      if (showRequested && mainWindow && !mainWindow.isDestroyed()) {
        presentMainWindow(mainWindow)
      }
    })
    .catch((error) => mainWindowLogger.error('Failed to show main window', error))
}

export function closeMainWindow(): void {
  showRequested = false
  cancelActiveHealthProbe()
  mainWindow?.close()
}

// 退出兜底：硬退出（app.exit）不触发窗口 close（#1954）。
export function saveMainWindowState(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    saveWindowState(mainWindow)
  }
}

export function getMainWindowRecoveryState(): {
  recoveryStage: 0 | 1 | 2
  surfaceSuspectReason: SurfaceSuspectReason | null
  isScreenLocked: boolean
  showRequested: boolean
  pendingMaximize: boolean
  activeProbeId: number | null
  lastTitleBarOverlay: Electron.TitleBarOverlayOptions | null
} {
  return {
    recoveryStage,
    surfaceSuspectReason,
    isScreenLocked,
    showRequested,
    pendingMaximize,
    activeProbeId: activeProbe?.probeId ?? null,
    lastTitleBarOverlay
  }
}

export function resetMainWindowRuntimeForTests(): void {
  clearQuitTimeout()
  clearDisplayChangeDebounce()
  cancelActiveHealthProbe()
  cleanupSystemWindowMonitors?.()
  cleanupSystemWindowMonitors = null
  systemWindowMonitorsRegistered = false

  mainWindow = null
  createWindowPromise = null
  reloadWindowPromise = null
  reloadWindowTarget = null
  initialRendererReady = false
  showRequested = false
  pendingMaximize = false
  currentWindowUsesFrame = false
  defaultTitleBarOverlay = null
  lastTitleBarOverlay = null
  isScreenLocked = false
  surfaceSuspectReason = null
  recoveryStage = 0
  gpuProcessGoneSeen = false
  gpuStallCount = 0
  nextProbeId = 0
  mainWindowCrashTimestamps = []
  surfaceRebuildTimestamps = []
  windowState = { width: MIN_WINDOW_WIDTH, height: MIN_WINDOW_HEIGHT }
}
