import { execFile } from 'child_process'
import { randomUUID } from 'crypto'
import { readFile, mkdir, rm } from 'fs/promises'
import { promisify } from 'util'
import { setTimeout as delay } from 'timers/promises'
import path from 'path'
import { existsSync, watch, type FSWatcher as NodeFSWatcher } from 'fs'
import chokidar, { type FSWatcher as ChokidarWatcher } from 'chokidar'
import { app, dialog, ipcMain, net } from 'electron'
import { mainWindow } from '../window'
import {
  getAppConfig,
  getControledMihomoConfig,
  getProfileItem,
  patchControledMihomoConfig,
  manageSmartOverride
} from '../config'
import {
  dataDir,
  coreLogPath,
  mihomoCoreDir,
  mihomoCorePath,
  mihomoProfileWorkDir,
  mihomoTestDir,
  mihomoWorkConfigPath,
  mihomoWorkDir,
  specificCoreDir
} from '../utils/dirs'
import { uploadRuntimeConfigIfChanged } from '../resolve/gistApi'
import { startMonitor } from '../resolve/trafficMonitor'
import { switchPacSysProxyToManual } from '../sys/sysproxy'
import { ensureRuntimeFiles, safeShowErrorBox } from '../utils/init'
import i18next from '../../shared/i18n'
import { managerLogger } from '../utils/logger'
import { createCoreLogWritableStream } from '../utils/logFile'
import { dismissNotification, showNotification } from '../utils/notification'
import {
  startMihomoTraffic,
  startMihomoConnections,
  startMihomoLogs,
  startMihomoMemory,
  stopMihomoConnections,
  stopMihomoTraffic,
  stopMihomoLogs,
  stopMihomoMemory,
  waitForMihomoLogsConnected,
  patchMihomoConfig,
  mihomoHotReloadConfig,
  getAxios
} from './mihomoApi'
import {
  createCoreOutputSession,
  DEFAULT_CORE_LOG_LINE_LIMIT,
  normalizeCoreLogLevel,
  setProcessCoreLogAttached,
  subscribeCoreApiLogs,
  type CoreOutputSession
} from './coreLog'
import { formatControllerEndpoint, type ControllerEndpoint } from './controller'
import { defaultHelperClient, LINUX_HELPER_SOCKET_PATH } from './helperClient'
import {
  attachHelperCore,
  buildCoreEnv,
  launchDirectCore,
  launchHelperCore,
  type CoreProcessLease
} from './launcher'
import { BLESSED_CORES_DIR } from './linuxElevation'
import { generateProfile } from './factory'
import { syncControlDnsAfterApply, type DnsOverrideGuardResult } from './dnsOverrideGuard'
import { syncSmartModelToTestDir } from './smartModel'
import {
  checkAdminRestartForTun as checkAdminRestartForTunWithRestart,
  getSessionAdminStatus,
  isLinuxServiceCoreAuthorized,
  isValidCoreName,
  resolveLinuxTunMode,
  setStopCoreBeforeAdminRestart,
  syncUpgradedBlessedCore,
  uninstallTunService as uninstallLinuxTunService,
  validateTunPermissionsOnStartup
} from './permissions'
import {
  cleanupSocketFile,
  cleanupWindowsNamedPipes,
  isInaccessibleCoreProcess,
  validateWindowsPipeAccess,
  waitForCoreReady,
  verifyProcessOwner
} from './process'
import { setPublicDNS, recoverDNS } from './dns'
import { parseTailscaleLog } from './tailscale-auth'
import { startProxyProviderWatcher, stopProxyProviderWatcher } from './providerWatcher'

// 重新导出权限相关函数
export {
  initAdminStatus,
  getSessionAdminStatus,
  checkAdminPrivileges,
  checkMihomoCorePermissions,
  checkHighPrivilegeCore,
  grantTunPermissions,
  restartAsAdmin,
  waitForAdminRestartSource,
  requestTunPermissions,
  showTunPermissionDialog,
  showErrorDialog,
  checkTunPermissions,
  manualGrantCorePermition,
  getTunElevationStatus,
  syncUpgradedBlessedCore
} from './permissions'
export { isElevationCancelledError, submitSudoPassword } from './linuxElevation'

export { getDefaultDevice } from './dns'

const execFilePromise = promisify(execFile)
const coreHookTimeout = 30000
const automaticRestartDelay = 750
// macOS 释放 utun 通常需要 1-2 秒；等待 3 秒后再升级为 SIGKILL，
// 避免新核心启动时旧核心仍占用虚拟网卡。
const coreShutdownTimeout = 3000
const resumeReloadDelay = 5000
// 同一次失败内核可能连打多行，10 秒内只提示一次，避免弹窗刷屏
const tunFailureReportInterval = 10000
const tunRecoveryDelay = 2000
const tunOfflineMaxChecks = 5
const tunDuplicateLineWindowMs = 500
const coreStartupLogsConnectTimeoutMs = 1000
const coreInitialProviderFallbackMs = 1500
const coreProcessNames = ['mihomo', 'mihomo-alpha', 'mihomo-smart', 'mihomo-specific'] as const
const tailscaleAuthNotificationKeyPrefix = 'tailscale-auth:'

interface TunErrorHandler {
  handle: (line: string) => Promise<void>
  dispose: () => void
}

let activeLease: CoreProcessLease | null = null
let activeLeaseUnsubscribe: (() => void) | null = null
let activeOutputSession: CoreOutputSession | null = null
let isRestarting = false
let isUninstallingService = false
let coreOperationPhase: 'initializing' | 'ready' | 'blocked' | 'shutting-down' = 'ready'
let coreOperationTail: Promise<void> = Promise.resolve()
let pendingRestart: Promise<void> | null = null
let queuedRestart: QueuedRestart | null = null

// 排队中的下一次重启：restartCore() 在已有重启进行时改用它，避免请求被静默丢弃
interface QueuedRestart {
  forceStop: boolean
  promise: Promise<void>
  resolve: () => void
  reject: (reason?: unknown) => void
}
let cancelActiveStartup: ((reason: Error) => void) | null = null
let automaticRestartController: AbortController | null = null
let resumeReloadTimer: NodeJS.Timeout | null = null
let activeTunErrorHandler: TunErrorHandler | null = null
const notifiedTailscaleAuthKeys = new Set<string>()
const tailscaleAuthKeysByName = new Map<string, Set<string>>()

// 文件监听器
let coreWatcher: ChokidarWatcher | null = null

type CoreStartupMode = 'log' | 'post-up' | 'attach'

interface CoreStartupHook {
  hookDir: string
  upFile: string
  upFileName: string
  postUpCommand: string
  postDownCommand: string
}

interface CoreHookWaiter {
  promise: Promise<void>
  cancel: (reason?: unknown) => void
}

export function hasCoreProcess(): boolean {
  return Boolean(activeLease?.isRunning())
}

export async function needsCoreRestartForTun(): Promise<boolean> {
  if (process.platform !== 'linux' || !hasCoreProcess()) return false
  const { core = 'mihomo' } = await getAppConfig()
  if (resolveLinuxTunMode(core) !== 'service') return false
  return (
    activeLease?.owner !== 'helper' &&
    (await isLinuxServiceCoreAuthorized(core, mihomoCorePath(core)))
  )
}

async function shouldUseLinuxHelper(core: string, corePath: string): Promise<boolean> {
  if (process.platform !== 'linux' || resolveLinuxTunMode(core) !== 'service') return false
  return isLinuxServiceCoreAuthorized(core, corePath)
}

export function beginCoreInitialization(): void {
  coreOperationPhase = 'initializing'
}

export function completeCoreInitialization(canStart: boolean): void {
  if (coreOperationPhase !== 'shutting-down') {
    coreOperationPhase = canStart ? 'ready' : 'blocked'
  }
}

function ensureCoreOperationAllowed(): void {
  if (coreOperationPhase === 'initializing') {
    throw new Error('Core is still initializing')
  }
  if (coreOperationPhase === 'blocked') {
    throw new Error('Core startup is unavailable because startup safety checks did not pass')
  }
  if (coreOperationPhase === 'shutting-down') {
    throw new Error('Core startup was cancelled because the application is shutting down')
  }
}

function ensureNotShuttingDown(): void {
  if (coreOperationPhase === 'shutting-down') {
    throw new Error('Core startup was cancelled because the application is shutting down')
  }
}

function runCoreOperation<T>(operation: () => Promise<T>): Promise<T> {
  const current = coreOperationTail.then(operation, operation)
  coreOperationTail = current.then(
    () => undefined,
    () => undefined
  )
  return current
}

function cancelAutomaticRestart(): void {
  automaticRestartController?.abort()
  automaticRestartController = null
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

function notifyTailscaleLog(line: string): void {
  const event = parseTailscaleLog(line)
  if (!event) return

  if (event.type === 'done') {
    clearTailscaleAuthNotifications(event.name)
    return
  }

  const { name, url } = event.request
  const id = `${tailscaleAuthNotificationKeyPrefix}${url}`
  if (notifiedTailscaleAuthKeys.has(id)) return

  notifiedTailscaleAuthKeys.add(id)
  const keys = tailscaleAuthKeysByName.get(name) ?? new Set<string>()
  keys.add(id)
  tailscaleAuthKeysByName.set(name, keys)

  showNotification({
    id,
    title: i18next.t('common.notification.tailscaleAuthTitle', { name }),
    body: i18next.t('common.notification.tailscaleAuthBody'),
    persistent: true,
    url
  })
}

export function clearTailscaleAuthNotifications(name?: string): void {
  const keys = name
    ? tailscaleAuthKeysByName.get(name)
    : new Set(
        Array.from(notifiedTailscaleAuthKeys).filter((key) =>
          key.startsWith(tailscaleAuthNotificationKeyPrefix)
        )
      )
  if (!keys) return

  for (const key of keys) {
    notifiedTailscaleAuthKeys.delete(key)
    dismissNotification(key)
  }

  if (name) tailscaleAuthKeysByName.delete(name)
  else tailscaleAuthKeysByName.clear()
}

function isTunRuntimeErrorLine(line: string): boolean {
  return (
    line.includes('Start TUN listening error') ||
    line.includes('configure tun interface: operation not permitted')
  )
}

subscribeCoreApiLogs((log) => {
  if (coreOperationPhase === 'shutting-down') return
  notifyTailscaleLog(log.payload)
  if (isTunRuntimeErrorLine(log.payload)) {
    void activeTunErrorHandler?.handle(log.payload)
  }
})

function hookTouchCommand(file: string): string {
  return process.platform === 'win32' ? `type nul > ${file}` : `: > ${shellQuote(file)}`
}

function coreHookDir(): string {
  if (process.platform === 'win32' && process.env.ProgramData) {
    return path.join(process.env.ProgramData, 'mihomo-party', 'core-hooks')
  }

  return path.join(dataDir(), 'core-hooks')
}

async function createCoreStartupHook(): Promise<CoreStartupHook> {
  const runId = randomUUID()
  const hookDir = coreHookDir()

  await rm(hookDir, { recursive: true, force: true })
  await mkdir(hookDir, { recursive: true })

  const upFileName = `${runId}.up`
  const downFileName = `${runId}.down`
  const upFile = path.join(hookDir, upFileName)
  const downFile = path.join(hookDir, downFileName)

  return {
    hookDir,
    upFile,
    upFileName,
    postUpCommand: hookTouchCommand(upFile),
    postDownCommand: hookTouchCommand(downFile)
  }
}

function createCoreHookWaiter(hook: CoreStartupHook): CoreHookWaiter {
  let watcher: NodeFSWatcher | undefined
  let timer: NodeJS.Timeout | undefined
  let completed = false

  let resolvePromise: () => void
  let rejectPromise: (reason?: unknown) => void

  const cleanup = (): void => {
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    if (watcher) {
      watcher.close()
      watcher = undefined
    }
  }

  const complete = (error?: unknown): void => {
    if (completed) return
    completed = true
    cleanup()
    if (error) {
      rejectPromise(error)
    } else {
      resolvePromise()
    }
  }

  const promise = new Promise<void>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject

    watcher = watch(hook.hookDir, (_eventType, filename) => {
      const changedFile = filename?.toString()
      if (changedFile === hook.upFileName || (!changedFile && existsSync(hook.upFile))) {
        complete()
      }
    })

    watcher.on('error', complete)

    timer = setTimeout(() => {
      complete(new Error(`Timed out waiting for core post-up: ${coreHookTimeout}ms`))
    }, coreHookTimeout)
  })

  return {
    promise,
    cancel: (reason) => {
      complete(reason ?? new Error('Core post-up waiter cancelled'))
    }
  }
}

async function stopPidFileCore(): Promise<void> {
  const pidPath = path.join(dataDir(), 'core.pid')
  if (!existsSync(pidPath)) return

  const pidString = await readFile(pidPath, 'utf-8').catch(() => '')
  const pid = parseInt(pidString.trim())
  if (!isNaN(pid)) {
    try {
      if (await verifyProcessOwner(pid, coreProcessNames)) {
        process.kill(pid, 'SIGINT')
        const deadline = Date.now() + coreShutdownTimeout
        let stillRunning = true
        while (stillRunning && Date.now() < deadline) {
          await delay(50)
          try {
            process.kill(pid, 0)
          } catch {
            stillRunning = false
          }
        }
        if (stillRunning) {
          try {
            process.kill(pid, 'SIGKILL')
          } catch {
            // ignore
          }
        }
      } else if (await isInaccessibleCoreProcess(pid)) {
        // 提权内核只能由管理员结束：保留 core.pid，以管理员身份运行时再结束它
        managerLogger.warn(
          `PID ${pid} is a core running with higher privileges and cannot be stopped without admin rights`
        )
        return
      } else {
        managerLogger.info(`PID ${pid} is not a known mihomo process, skipping kill`)
      }
    } catch {
      // ignore
    }
  }

  await rm(pidPath).catch(() => {})
}

// 初始化核心文件监听
export function initCoreWatcher(): void {
  if (coreWatcher) return

  // 内核自我升级会在自身所在目录建 meta-update：随包内核在 sidecar，指定版本内核在数据目录（Linux Helper 下在受控目录）
  const watchTargets = [
    path.join(mihomoCoreDir(), 'meta-update'),
    path.join(specificCoreDir(), 'meta-update')
  ]
  if (process.platform === 'linux') {
    watchTargets.push(path.join(BLESSED_CORES_DIR, 'meta-update'))
  }
  coreWatcher = chokidar.watch(watchTargets, {})
  coreWatcher.on('unlinkDir', async (dirPath) => {
    if (process.platform === 'linux' && path.dirname(dirPath) === BLESSED_CORES_DIR) {
      await syncUpgradedBlessedCore().catch((e) =>
        managerLogger.warn('Failed to sync self-upgraded blessed core', e)
      )
    }
    // 等待核心自我更新完成，避免与核心自动重启产生竞态
    await new Promise((resolve) => setTimeout(resolve, 3000))
    try {
      await restartCore(true)
    } catch (e) {
      safeShowErrorBox('mihomo.error.coreStartFailed', `${e}`)
    }
  })

  // 监听 restartCore 事件（用于 DNS 状态恢复等场景，避免循环依赖）
  ipcMain.removeAllListeners('restartCore')
  ipcMain.on('restartCore', async () => {
    await restartCore()
    mainWindow?.webContents.send('appConfigUpdated')
  })
}

// 清理核心文件监听
export function cleanupCoreWatcher(): void {
  if (coreWatcher) {
    coreWatcher.close()
    coreWatcher = null
  }
}

export function buildDirectControllerEndpoint(): ControllerEndpoint {
  if (process.platform === 'win32') {
    const isAdmin = getSessionAdminStatus()
    const sessionId = process.env.SESSIONNAME || process.env.USERNAME || 'default'
    const processId = process.pid
    const pipePath = isAdmin
      ? `\\\\.\\pipe\\MihomoParty\\mihomo-admin-${sessionId}-${processId}`
      : `\\\\.\\pipe\\MihomoParty\\mihomo-user-${sessionId}-${processId}`
    return { type: 'pipe', pipePath }
  }

  const uid = process.getuid?.() ?? 'unknown'
  const processId = process.pid
  return { type: 'unix', socketPath: `/tmp/mihomo-party-${uid}-${processId}.sock` }
}

export const getMihomoControllerEndpoint = (): ControllerEndpoint => {
  return activeLease?.controller ?? buildDirectControllerEndpoint()
}

// 核心配置接口
interface CoreConfig {
  coreName: string
  corePath: string
  workDir: string
  safePath?: string
  controllerEndpoint: ControllerEndpoint
  useHelper: boolean
  logLevel: LogLevel
  startupLogLevelOverridden: boolean
  tunEnabled: boolean
  autoSetDNS: boolean
  cpuPriority: string
  ageSecretKey?: string
  detached: boolean
  startupMode: CoreStartupMode
  startupHook?: CoreStartupHook
  dnsGuard: DnsOverrideGuardResult
}

// 准备核心配置
async function prepareCore(detached: boolean, skipStop = false): Promise<CoreConfig> {
  await ensureRuntimeFiles()

  const [appConfig, mihomoConfig] = await Promise.all([getAppConfig(), getControledMihomoConfig()])

  const {
    core = 'mihomo',
    autoSetDNS = true,
    diffWorkDir = false,
    mihomoCpuPriority = 'PRIORITY_NORMAL',
    coreStartupMode = 'log',
    testProfileOnStart = true
  } = appConfig

  const { 'log-level': logLevel = 'info' as LogLevel, tun } = mihomoConfig
  const corePath = mihomoCorePath(core)
  const useHelper = !detached && (await shouldUseLinuxHelper(core, corePath))

  const startupMode: CoreStartupMode =
    !useHelper && coreStartupMode === 'post-up' ? 'post-up' : 'log'
  const ensureStartupLogLevel = !detached && startupMode === 'log'
  const normalizedLogLevel = normalizeCoreLogLevel(logLevel)

  // 清理轻量模式遗留的后台核心
  await stopPidFileCore()

  // 管理 Smart 内核覆写配置
  await manageSmartOverride()

  // generateProfile 返回实际使用的 current
  const generated = await generateProfile(undefined, { ensureStartupLogLevel })
  const current = generated.profileId
  const dnsGuard = generated.dnsGuard
  const effectiveLogLevel = generated.effectiveLogLevel ?? normalizedLogLevel
  const startupLogLevelOverridden =
    generated.startupLogLevelOverridden ??
    (ensureStartupLogLevel && !['info', 'debug'].includes(effectiveLogLevel))
  const ageSecretKey = (await getProfileItem(current))?.ageSecretKey || ''
  if (testProfileOnStart) {
    await checkProfile(current, core, diffWorkDir, ageSecretKey)
  }
  if (!skipStop && hasCoreProcess()) {
    await stopCoreInternal()
  }
  await cleanupSocketFile()

  // 设置 DNS
  if (tun?.enable && autoSetDNS) {
    ensureNotShuttingDown()
    try {
      await setPublicDNS()
    } catch (error) {
      managerLogger.error('set dns failed', error)
    }
    ensureNotShuttingDown()
  }

  const controllerEndpoint = buildDirectControllerEndpoint()
  if (!useHelper) {
    managerLogger.info(`Using controller endpoint: ${formatControllerEndpoint(controllerEndpoint)}`)
    if (controllerEndpoint.type === 'pipe') {
      await validateWindowsPipeAccess(controllerEndpoint.pipePath)
    }
  }

  const startupHook =
    !detached && !useHelper && startupMode === 'post-up' ? await createCoreStartupHook() : undefined

  return {
    coreName: core,
    corePath,
    workDir: diffWorkDir ? mihomoProfileWorkDir(current) : mihomoWorkDir(),
    safePath: diffWorkDir ? mihomoWorkDir() : undefined,
    controllerEndpoint,
    useHelper,
    logLevel: effectiveLogLevel,
    startupLogLevelOverridden,
    tunEnabled: tun?.enable ?? false,
    autoSetDNS,
    cpuPriority: mihomoCpuPriority,
    ageSecretKey,
    detached,
    startupMode,
    startupHook,
    dnsGuard
  }
}

async function launchCoreLease(config: CoreConfig): Promise<CoreProcessLease> {
  const {
    coreName,
    corePath,
    workDir,
    safePath,
    controllerEndpoint,
    useHelper,
    tunEnabled,
    cpuPriority,
    ageSecretKey,
    detached,
    startupMode,
    startupHook
  } = config

  if (useHelper && isValidCoreName(coreName)) {
    managerLogger.info(`Launching core "${coreName}" via Linux helper (startup mode: log)`)
    try {
      const lease = await launchHelperCore({
        coreName,
        workDir,
        safePath,
        ageSecretKey
      })
      managerLogger.info(
        `Helper core started, PID: ${lease.pid}, controller: ${formatControllerEndpoint(lease.controller)}`
      )
      return lease
    } catch (error) {
      if (tunEnabled) {
        throw error
      }
      managerLogger.warn(
        'Helper launch failed while TUN is disabled; falling back to direct core',
        error
      )
    }
  }

  if (startupHook) {
    managerLogger.info(`Core startup mode: post-up, post-up command: ${startupHook.postUpCommand}`)
  } else if (!detached) {
    managerLogger.info(`Core startup mode: ${startupMode}`)
  }

  return launchDirectCore({
    corePath,
    workDir,
    safePath,
    controller: controllerEndpoint,
    cpuPriority,
    ageSecretKey,
    detached,
    postUpCommand: startupHook?.postUpCommand,
    postDownCommand: startupHook?.postDownCommand
  })
}

export interface CompleteCoreStartupOptions {
  restoreLogLevel?: boolean
  notifyDataUpdated?: boolean
}

function notifyRendererCoreDataUpdated(): void {
  mainWindow?.webContents.send('groupsUpdated')
  mainWindow?.webContents.send('rulesUpdated')
}

// 内核就绪后的收尾。Gist 同步要经本地代理请求 GitHub 两次，慢的时候要好几秒，而界面刷新并不依赖它：
// 日志级别恢复后就通知界面，不再等同步完成，否则切换订阅后代理组会一直停在旧订阅上。
export async function completeCoreStartup(
  logLevel: LogLevel,
  options: CompleteCoreStartupOptions = {}
): Promise<void> {
  const { restoreLogLevel = true, notifyDataUpdated = true } = options
  const gistSync = uploadRuntimeConfigIfChanged().catch((error) => {
    managerLogger.warn('Failed to sync runtime config to Gist', error)
  })
  try {
    if (restoreLogLevel) {
      await patchMihomoConfig({ 'log-level': logLevel })
    }
  } finally {
    if (notifyDataUpdated) {
      notifyRendererCoreDataUpdated()
    }
  }
  await gistSync
}

function canonicalTunErrorKey(line: string): string {
  const trimmed = line.trim()
  for (const marker of [
    'Start TUN listening error',
    'configure tun interface: operation not permitted'
  ]) {
    const idx = trimmed.indexOf(marker)
    if (idx >= 0) {
      let key = trimmed.slice(idx)
      if (trimmed.includes('msg="') && key.endsWith('"')) {
        key = key.slice(0, -1)
      }
      return key
    }
  }
  return trimmed
}

export function createTunErrorHandler(
  isActive: () => boolean = () => coreOperationPhase !== 'shutting-down'
): TunErrorHandler {
  let timer: NodeJS.Timeout | null = null
  let retriedAt = -Infinity
  let lastReportedAt = -Infinity
  let lastHandledKey = ''
  let lastHandledAt = -Infinity

  const dispose = (): void => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  const disableAndNotify = async (line: string): Promise<void> => {
    if (Date.now() - lastReportedAt <= tunFailureReportInterval) return
    lastReportedAt = Date.now()
    await patchControledMihomoConfig({ tun: { enable: false } }).catch((error) => {
      managerLogger.warn('Failed to disable TUN after listening error', error)
    })
    mainWindow?.webContents.send('controledMihomoConfigUpdated')
    ipcMain.emit('updateTrayMenu')
    // 不能用 showErrorBox/showMessageBoxSync：模态框会卡住主进程，内核 stdout 写满后会一起卡死
    dialog
      .showMessageBox({
        type: 'error',
        title: i18next.t('tun.error.tunStartFailed'),
        message: i18next.t('tun.error.tunStartFailed'),
        detail: line.trim()
      })
      .catch(() => {})
  }

  const scheduleRecovery = (offlineChecks = 0): void => {
    timer = setTimeout(async () => {
      timer = null
      if (!isActive()) return
      if (!net.isOnline()) {
        if (offlineChecks < tunOfflineMaxChecks) scheduleRecovery(offlineChecks + 1)
        return
      }
      try {
        const { tun } = await getControledMihomoConfig()
        if (!tun?.enable || !isActive() || !net.isOnline()) return
        retriedAt = Date.now()
        await mihomoHotReloadConfig()
      } catch (error) {
        managerLogger.warn('Failed to recover TUN after listening error', error)
      }
    }, tunRecoveryDelay)
  }

  const handle = async (line: string): Promise<void> => {
    if (!isActive()) return
    const dedupKey = canonicalTunErrorKey(line)
    const now = Date.now()
    if (
      dedupKey &&
      dedupKey === lastHandledKey &&
      now - lastHandledAt <= tunDuplicateLineWindowMs
    ) {
      return
    }
    lastHandledKey = dedupKey
    lastHandledAt = now

    managerLogger.error('TUN listening error detected:', line.trim())
    if (/operation not permitted|access is denied/i.test(line)) {
      dispose()
      retriedAt = -Infinity
      await disableAndNotify(line)
      return
    }
    if (timer || Date.now() - lastReportedAt <= tunFailureReportInterval) return
    if (Date.now() - retriedAt <= tunFailureReportInterval && net.isOnline()) {
      retriedAt = -Infinity
      await disableAndNotify(line)
      return
    }
    retriedAt = -Infinity
    scheduleRecovery()
  }

  return { handle, dispose }
}

async function resolveCurrentConfiguredLogLevel(fallback: LogLevel): Promise<LogLevel> {
  const latestConfig = await getControledMihomoConfig().catch(() => undefined)
  if (latestConfig?.['log-level']) {
    return normalizeCoreLogLevel(latestConfig['log-level'])
  }
  return fallback
}

// 设置核心进程事件监听
function setupCoreListeners(
  lease: CoreProcessLease,
  config: CoreConfig,
  hookWaiter: CoreHookWaiter | undefined,
  resolve: (value: Promise<void>[]) => void,
  reject: (reason: unknown) => void
): void {
  const { logLevel, startupLogLevelOverridden, startupMode } = config
  let startupSettled = false
  let sawApiReady = false
  let sawInitialProviderReady = false
  let startupCompletionStarted = false
  let controllerReadyPromise: Promise<void> | null = null
  let apiStreamsPromise: Promise<void> | null = null
  let providerFallbackTimer: NodeJS.Timeout | undefined
  let resolveCompletionPromise!: () => void
  const completionPromise = new Promise<void>((res) => {
    resolveCompletionPromise = res
  })

  const clearProviderFallbackTimer = (): void => {
    if (providerFallbackTimer) {
      clearTimeout(providerFallbackTimer)
      providerFallbackTimer = undefined
    }
  }

  const startupTimer =
    startupMode === 'log'
      ? setTimeout(() => {
          rejectStartup(new Error(`Timed out waiting for core API readiness: ${coreHookTimeout}ms`))
        }, coreHookTimeout)
      : undefined

  const isCurrentAttemptActive = (): boolean =>
    activeLease === lease && coreOperationPhase !== 'shutting-down'

  const coreLogStream = createCoreLogWritableStream(coreLogPath)
  coreLogStream.on?.('error', () => {})

  const rawOutputSession = createCoreOutputSession({
    maxLineLength: DEFAULT_CORE_LOG_LINE_LIMIT,
    writeRaw: (chunk) => {
      coreLogStream.write(chunk)
    },
    onLine: (line) => {
      handleCoreOutputLine(line)
    }
  })
  const outputSession: CoreOutputSession = {
    pushChunk: rawOutputSession.pushChunk,
    pushLine: rawOutputSession.pushLine,
    get closed() {
      return rawOutputSession.closed
    },
    close: () => {
      clearProviderFallbackTimer()
      rawOutputSession.close()
      resolveCompletionPromise()
    }
  }

  activeOutputSession?.close()
  activeOutputSession = outputSession
  setProcessCoreLogAttached(true)

  const detachOutputSession = (): void => {
    outputSession.close()
    if (activeOutputSession === outputSession) {
      activeOutputSession = null
      setProcessCoreLogAttached(false)
    }
  }

  const resolveStartup = (value: Promise<void>[]): void => {
    if (startupSettled) return
    startupSettled = true
    if (startupTimer) clearTimeout(startupTimer)
    resolve(value)
  }

  const rejectStartup = (reason: unknown): void => {
    if (startupSettled) return
    startupSettled = true
    if (startupTimer) clearTimeout(startupTimer)
    hookWaiter?.cancel(reason)
    detachOutputSession()
    if (activeLease === lease) {
      activeLease = null
      activeLeaseUnsubscribe?.()
      activeLeaseUnsubscribe = null
      void lease.stop({ timeoutMs: coreShutdownTimeout }).catch(() => {})
    }
    reject(reason)
  }

  const ensureControllerReady = async (): Promise<void> => {
    await waitForCoreReady()
    if (!isCurrentAttemptActive()) return
    await getAxios(true)
  }

  const startMihomoApiStreams = async (
    readyPromise: Promise<void> = ensureControllerReady()
  ): Promise<void> => {
    await readyPromise
    if (!isCurrentAttemptActive()) return
    await Promise.all([
      startMihomoTraffic(),
      startMihomoConnections(),
      startMihomoLogs(),
      startMihomoMemory()
    ])
    if (!isCurrentAttemptActive()) return
    void startProxyProviderWatcher()
  }

  activeTunErrorHandler?.dispose()
  const tunErrorHandler = createTunErrorHandler(isCurrentAttemptActive)
  activeTunErrorHandler = tunErrorHandler

  activeLeaseUnsubscribe?.()
  const unsubscribe = lease.subscribe({
    onOutputChunk: (stream, chunk) => {
      outputSession.pushChunk(stream, chunk)
    },
    onOutputLine: (stream, line) => {
      outputSession.pushLine(stream, line)
    },
    onError: (error) => {
      managerLogger.error('Core process error', error)
      rejectStartup(new Error(`Failed to start core process: ${error.message}`))
    },
    onExit: async (code, signal) => {
      if (activeLeaseUnsubscribe === unsubscribe) {
        activeLeaseUnsubscribe = null
      }
      hookWaiter?.cancel(
        new Error(`Core startup failed before post-up, code: ${code}, signal: ${signal}`)
      )
      detachOutputSession()
      tunErrorHandler.dispose()
      if (activeTunErrorHandler === tunErrorHandler) {
        activeTunErrorHandler = null
      }
      managerLogger.info(`Core closed, code: ${code}, signal: ${signal}`)

      if (activeLease === lease) {
        activeLease = null
      }

      if (coreOperationPhase === 'shutting-down') {
        rejectStartup(new Error('Core closed because the application is shutting down'))
        return
      }

      if (isRestarting || isUninstallingService) {
        managerLogger.info('Core closed during restart or service uninstall, skipping auto-restart')
        rejectStartup(new Error('Core startup was interrupted by restart'))
        return
      }

      if (coreOperationPhase === 'ready') {
        managerLogger.info('Try Restart Core after unexpected exit')
        try {
          await restartCoreAfterUnexpectedExit()
          resolveStartup([])
        } catch (error) {
          managerLogger.error('Automatic core recovery failed', error)
          rejectStartup(error)
        }
      } else {
        await runCoreOperation(() => stopCoreInternal())
        rejectStartup(new Error(`Core exited before startup completed, code: ${code}`))
      }
    }
  })
  activeLeaseUnsubscribe = unsubscribe

  const maybeRunLogStartupCompletion = (): void => {
    if (
      !sawApiReady ||
      !sawInitialProviderReady ||
      startupCompletionStarted ||
      !isCurrentAttemptActive()
    ) {
      return
    }
    startupCompletionStarted = true
    clearProviderFallbackTimer()

    void (async () => {
      try {
        if (controllerReadyPromise) {
          await controllerReadyPromise.catch(() => {})
        }
        if (!isCurrentAttemptActive()) return
        // 控制器可连通且初始 provider 已就绪时立即通知前端拉取代理组，
        // 避免被后续 WebSocket 建连或阻塞在 Mihomo generalLock 上的 PATCH /configs 拖慢数秒。
        notifyRendererCoreDataUpdated()

        if (apiStreamsPromise) {
          await apiStreamsPromise.catch(() => {})
        }
        if (!isCurrentAttemptActive()) return
        if (startupLogLevelOverridden) {
          await waitForMihomoLogsConnected(coreStartupLogsConnectTimeoutMs).catch(() => false)
          if (!isCurrentAttemptActive()) return
        }
        const targetLevel = await resolveCurrentConfiguredLogLevel(logLevel)
        if (!isCurrentAttemptActive()) return
        const shouldRestoreLogLevel = startupLogLevelOverridden || targetLevel !== logLevel
        await completeCoreStartup(targetLevel, {
          restoreLogLevel: shouldRestoreLogLevel,
          notifyDataUpdated: false
        })
      } catch (error) {
        managerLogger.warn('Failed to complete core startup', error)
      } finally {
        resolveCompletionPromise()
      }
    })()
  }

  function handleCoreOutputLine(line: string): void {
    notifyTailscaleLog(line)

    if (line.includes('configure tun interface: operation not permitted')) {
      if (!startupSettled) {
        tunErrorHandler.dispose()
        void (async () => {
          await patchControledMihomoConfig({ tun: { enable: false } }).catch((error) => {
            managerLogger.warn('Failed to disable TUN after permission error', error)
          })
          mainWindow?.webContents.send('controledMihomoConfigUpdated')
          ipcMain.emit('updateTrayMenu')
          rejectStartup(i18next.t('tun.error.tunPermissionDenied'))
        })()
      } else {
        void tunErrorHandler.handle(line)
      }
      return
    }

    if (line.includes('Start TUN listening error')) {
      void tunErrorHandler.handle(line)
    }

    const isControllerError =
      (process.platform !== 'win32' && line.includes('External controller unix listen error')) ||
      (process.platform === 'win32' && line.includes('External controller pipe listen error'))

    if (isControllerError && !startupSettled) {
      managerLogger.error('External controller listen error detected:', line)
      void (async () => {
        if (process.platform === 'win32') {
          managerLogger.info('Attempting Windows pipe cleanup and retry...')
          try {
            await cleanupWindowsNamedPipes(true)
            await new Promise((r) => setTimeout(r, 2000))
          } catch (cleanupError) {
            managerLogger.error('Pipe cleanup failed:', cleanupError)
          }
        }
        rejectStartup(i18next.t('mihomo.error.externalControllerListenError'))
      })()
      return
    }

    if (startupMode === 'post-up' || startupMode === 'attach') {
      return
    }

    if (
      !sawInitialProviderReady &&
      line.toLowerCase().includes('start initial compatible provider default')
    ) {
      sawInitialProviderReady = true
    }

    const isApiReady =
      (process.platform !== 'win32' && line.includes('RESTful API unix listening at')) ||
      (process.platform === 'win32' && line.includes('RESTful API pipe listening at')) ||
      line.includes('RESTful API tcp listening at') ||
      line.includes('RESTful API http listening at')

    if (isApiReady && !sawApiReady) {
      sawApiReady = true
      resolveStartup([completionPromise])
      controllerReadyPromise = ensureControllerReady()
      controllerReadyPromise
        .then(() => {
          if (sawInitialProviderReady || startupCompletionStarted || !isCurrentAttemptActive()) {
            return
          }
          providerFallbackTimer = setTimeout(() => {
            providerFallbackTimer = undefined
            if (!sawInitialProviderReady && isCurrentAttemptActive()) {
              sawInitialProviderReady = true
              maybeRunLogStartupCompletion()
            }
          }, coreInitialProviderFallbackMs)
        })
        .catch(() => {})
      apiStreamsPromise = startMihomoApiStreams(controllerReadyPromise)
      apiStreamsPromise.catch((error) => {
        managerLogger.warn('Failed to start Mihomo API streams', error)
      })
    }

    maybeRunLogStartupCompletion()
  }

  if (startupMode === 'post-up') {
    if (!hookWaiter) {
      rejectStartup(new Error('Core post-up startup mode requires a startup hook'))
      return
    }

    hookWaiter.promise
      .then(async () => {
        if (!isCurrentAttemptActive()) {
          rejectStartup(new Error('Core startup was cancelled before post-up completion'))
          return
        }
        managerLogger.info('Core post-up hook triggered')
        await startMihomoApiStreams()
        if (!isCurrentAttemptActive()) {
          rejectStartup(new Error('Core startup was cancelled during post-up stream setup'))
          return
        }
        const targetLevel = await resolveCurrentConfiguredLogLevel(logLevel)
        if (!isCurrentAttemptActive()) {
          rejectStartup(new Error('Core startup was cancelled before post-up completion'))
          return
        }
        resolveStartup([
          completeCoreStartup(targetLevel, { restoreLogLevel: targetLevel !== logLevel })
        ])
      })
      .catch(rejectStartup)
  }

  if (startupMode === 'attach') {
    startMihomoApiStreams()
      .then(async () => {
        if (!isCurrentAttemptActive()) {
          rejectStartup(new Error('Core attach was cancelled during stream setup'))
          return
        }
        const targetLevel = await resolveCurrentConfiguredLogLevel(logLevel)
        if (!isCurrentAttemptActive()) {
          rejectStartup(new Error('Core attach was cancelled before completion'))
          return
        }
        resolveStartup([completeCoreStartup(targetLevel, { restoreLogLevel: false })])
      })
      .catch(rejectStartup)
  }

  cancelActiveStartup = (reason) => rejectStartup(reason)
}

interface CoreStartAttempt {
  readiness: Promise<Promise<void>[]>
}

function createCoreReadinessAttempt(
  lease: CoreProcessLease,
  config: CoreConfig,
  hookWaiter?: CoreHookWaiter
): CoreStartAttempt {
  const readiness = new Promise<Promise<void>[]>((resolve, reject) => {
    setupCoreListeners(lease, config, hookWaiter, resolve, reject)
  }).then(async (value) => {
    try {
      await syncControlDnsAfterApply(config.dnsGuard)
    } catch (error) {
      managerLogger.warn('Failed to sync DNS override state after core start', error)
    }
    return value
  })
  const activeCancel = cancelActiveStartup
  readiness.then(
    () => {
      if (cancelActiveStartup === activeCancel) cancelActiveStartup = null
    },
    () => {
      if (cancelActiveStartup === activeCancel) cancelActiveStartup = null
    }
  )
  return { readiness }
}

async function tryAttachExistingHelperCore(): Promise<CoreStartAttempt | null> {
  if (process.platform !== 'linux' || !existsSync(LINUX_HELPER_SOCKET_PATH)) {
    return null
  }

  const status = await defaultHelperClient.status().catch(() => null)
  if (!status || status.state !== 'running_detached' || !status.session) {
    return null
  }

  const detachedSession = status.session
  const [appConfig, mihomoConfig] = await Promise.all([getAppConfig(), getControledMihomoConfig()])
  const {
    core = 'mihomo',
    autoSetDNS = true,
    diffWorkDir = false,
    mihomoCpuPriority = 'PRIORITY_NORMAL'
  } = appConfig
  const corePath = mihomoCorePath(core)

  if (detachedSession.coreName !== core || !(await shouldUseLinuxHelper(core, corePath))) {
    managerLogger.info(
      `Stopping detached helper core "${detachedSession.coreName}" because current config uses "${core}"`
    )
    await defaultHelperClient.stop(detachedSession.sessionId).catch((error) => {
      managerLogger.warn('Failed to stop mismatched detached helper core', error)
    })
    return null
  }

  try {
    await ensureRuntimeFiles()
    await stopPidFileCore()
    await manageSmartOverride()
    const generated = await generateProfile(undefined, { ensureStartupLogLevel: false })
    ensureNotShuttingDown()

    const lease = await attachHelperCore(detachedSession)
    if (coreOperationPhase === 'shutting-down') {
      await lease.stop({ timeoutMs: coreShutdownTimeout }).catch(() => {})
      ensureNotShuttingDown()
    }
    activeLease = lease

    // Probe controller responsiveness before wiring listeners so a dead detached session
    // falls back cleanly without holding runCoreOperation across setupCoreListeners.
    await waitForCoreReady()
    ensureNotShuttingDown()

    const effectiveLogLevel =
      generated.effectiveLogLevel ?? normalizeCoreLogLevel(mihomoConfig['log-level'])
    const config: CoreConfig = {
      coreName: core,
      corePath,
      workDir: diffWorkDir ? mihomoProfileWorkDir(generated.profileId) : mihomoWorkDir(),
      safePath: diffWorkDir ? mihomoWorkDir() : undefined,
      controllerEndpoint: lease.controller,
      useHelper: true,
      logLevel: effectiveLogLevel,
      startupLogLevelOverridden: false,
      tunEnabled: mihomoConfig.tun?.enable ?? false,
      autoSetDNS,
      cpuPriority: mihomoCpuPriority,
      detached: false,
      startupMode: 'attach',
      dnsGuard: generated.dnsGuard
    }

    const attempt = createCoreReadinessAttempt(lease, config)
    managerLogger.info(`Re-attached to detached helper core "${core}", PID: ${lease.pid}`)
    return attempt
  } catch (error) {
    const shuttingDown = coreOperationPhase === 'shutting-down'
    const attachedLease = activeLease
    activeLease = null
    activeLeaseUnsubscribe?.()
    activeLeaseUnsubscribe = null
    if (shuttingDown) {
      await attachedLease?.stop({ timeoutMs: coreShutdownTimeout }).catch(() => {})
      throw error
    }
    managerLogger.warn('Failed to re-attach detached helper session; restarting fresh core', error)
    await defaultHelperClient.stop(detachedSession.sessionId).catch(() => {})
    return null
  }
}

async function startCoreInternal(detached = false, skipStop = false): Promise<CoreStartAttempt> {
  ensureNotShuttingDown()
  clearTailscaleAuthNotifications()
  if (!detached && !skipStop) {
    const attached = await tryAttachExistingHelperCore()
    if (attached) {
      return attached
    }
  }
  const config = await prepareCore(detached, skipStop)
  ensureNotShuttingDown()
  const hookWaiter = config.startupHook ? createCoreHookWaiter(config.startupHook) : undefined
  const lease = await launchCoreLease(config)
  activeLease = lease

  if (detached) {
    managerLogger.info(
      `Core process detached successfully on ${process.platform}, PID: ${lease.pid}`
    )
    return { readiness: Promise.resolve([new Promise(() => {})]) }
  }

  return createCoreReadinessAttempt(lease, config, hookWaiter)
}

// 互斥只覆盖 prepare/spawn；API-ready 等待在队列外进行，避免 close handler 自重启死锁。
function queueCoreStart(detached = false, skipStop = false): Promise<Promise<void>[]> {
  return runCoreOperation(async () => {
    ensureNotShuttingDown()
    if (!detached && !skipStop && hasCoreProcess()) {
      return { readiness: Promise.resolve<Promise<void>[]>([]) }
    }
    return startCoreInternal(detached, skipStop)
  }).then((attempt) => attempt.readiness)
}

export function startCore(detached = false, skipStop = false): Promise<Promise<void>[]> {
  ensureCoreOperationAllowed()
  return queueCoreStart(detached, skipStop)
}

// 启动期唯一的例外入口：安全检查通过后由主流程调用，仍受退出状态保护。
export async function startCoreForStartup(): Promise<Promise<void>[]> {
  if (coreOperationPhase === 'blocked') {
    throw new Error('Core startup is unavailable because startup safety checks did not pass')
  }
  ensureNotShuttingDown()
  if (process.platform === 'linux') {
    await ensureRuntimeFiles()
    ensureNotShuttingDown()
    await validateTunPermissionsOnStartup(restartCore, { skipHotPatch: true })
    ensureNotShuttingDown()
  }
  return queueCoreStart()
}

async function stopCoreInternal(force = false, cancelStartup = true): Promise<void> {
  if (!force && process.platform === 'darwin') {
    try {
      await recoverDNS()
    } catch (error) {
      managerLogger.error('recover dns failed', error)
    }
  }

  const stoppedLease = stopCoreProcessAndStreams(cancelStartup)

  try {
    await stoppedLease?.stop({ force, timeoutMs: coreShutdownTimeout })
  } catch (error) {
    managerLogger.error(
      `Core PID ${stoppedLease?.pid ?? 'unknown'} refused to exit within ${coreShutdownTimeout}ms`,
      error
    )
  }

  await cleanupStoppedCoreResources()
}

function stopCoreProcessAndStreams(cancelStartup = true): CoreProcessLease | null {
  const stoppedLease = activeLease
  activeLease = null
  activeLeaseUnsubscribe?.()
  activeLeaseUnsubscribe = null

  if (cancelStartup) {
    cancelActiveStartup?.(new Error('Core startup was cancelled by a stop request'))
    cancelActiveStartup = null
  }

  activeOutputSession?.close()
  activeOutputSession = null
  setProcessCoreLogAttached(false)

  activeTunErrorHandler?.dispose()
  activeTunErrorHandler = null
  clearTailscaleAuthNotifications()

  stopMihomoTraffic()
  stopMihomoConnections()
  stopMihomoLogs()
  stopMihomoMemory()
  stopProxyProviderWatcher()

  return stoppedLease
}

async function cleanupStoppedCoreResources(): Promise<void> {
  try {
    await getAxios(true)
  } catch (error) {
    managerLogger.warn('Failed to refresh axios instance:', error)
  }

  await stopPidFileCore()
  await cleanupSocketFile()
}

export async function stopCore(force = false): Promise<void> {
  ensureCoreOperationAllowed()
  cancelAutomaticRestart()
  return runCoreOperation(() => stopCoreInternal(force))
}

// 退出不排队等待启动/重启完成：先同步终止子进程，再做有界清理。
// SIGINT 之后必须确认核心真的退出：core.pid 只在轻量模式写入，普通运行时
// stopPidFileCore 是空操作，没有任何 SIGKILL 兜底。核心若在退出预算内没走完
// （例如 TUN 拆除慢），主进程 app.exit() 后它就成了孤儿进程。
// Linux watchdog 也要留到确认退出之后再撤，否则最后一道兜底先于核心消失。
export async function stopCoreForExit(): Promise<void> {
  coreOperationPhase = 'shutting-down'
  cancelAutomaticRestart()
  const stoppedLease = stopCoreProcessAndStreams(true)
  await Promise.allSettled([
    recoverDNS({ force: true, timeout: 750 }),
    cleanupStoppedCoreResources(),
    stoppedLease?.stop({ keepWatchdog: true, timeoutMs: coreShutdownTimeout })
  ])
}

setStopCoreBeforeAdminRestart(stopCore)

async function restartCoreOnce(forceStop: boolean): Promise<void> {
  const startAttempt = await runCoreOperation(async () => {
    await stopCoreInternal(forceStop)
    return startCoreInternal(false, true)
  })
  await startAttempt.readiness
}

function createQueuedRestart(forceStop = false): QueuedRestart {
  let resolve: () => void = () => {}
  let reject: (reason?: unknown) => void = () => {}
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { forceStop, promise, resolve, reject }
}

// 当前一步结束后接力：有排队项就无缝启动下一次重启，否则清理状态
function advanceRestartQueue(finished: Promise<void>): void {
  if (pendingRestart !== finished) return

  const next = queuedRestart
  if (!next) {
    isRestarting = false
    pendingRestart = null
    return
  }

  queuedRestart = null
  // 两次重启之间保持 isRestarting，避免间隙里的 close 事件误触自动重启
  runTrackedRestart(async () => {
    ensureCoreOperationAllowed()
    await restartCoreOnce(next.forceStop)
  }, next)
}

function runTrackedRestart(
  operation: () => Promise<void>,
  deferred: QueuedRestart = createQueuedRestart()
): Promise<void> {
  isRestarting = true
  pendingRestart = deferred.promise
  operation().then(
    () => {
      advanceRestartQueue(deferred.promise)
      deferred.resolve()
    },
    (error) => {
      advanceRestartQueue(deferred.promise)
      deferred.reject(error)
    }
  )
  return deferred.promise
}

function trackCoreRestart(operation: () => Promise<void>): Promise<void> {
  if (pendingRestart) return pendingRestart
  return runTrackedRestart(operation)
}

async function restartCoreAfterUnexpectedExit(): Promise<void> {
  ensureCoreOperationAllowed()
  const controller = new AbortController()
  automaticRestartController = controller
  try {
    await trackCoreRestart(async () => {
      try {
        await restartCoreOnce(true)
      } catch (error) {
        if (controller.signal.aborted || coreOperationPhase === 'shutting-down') throw error

        managerLogger.warn('Automatic core restart failed (attempt 1/2), retrying', error)
        await delay(automaticRestartDelay, undefined, { signal: controller.signal })
        await restartCoreOnce(true)
      }
    })
  } finally {
    if (automaticRestartController === controller) automaticRestartController = null
  }
}

export function restartCore(forceStop = false): Promise<void> {
  ensureCoreOperationAllowed()
  if (!pendingRestart) return runTrackedRestart(() => restartCoreOnce(forceStop))
  // 重启已在进行：并入排队项，等当前一步完成后按最新配置再重启一次
  if (queuedRestart) {
    queuedRestart.forceStop ||= forceStop
    return queuedRestart.promise
  }
  queuedRestart = createQueuedRestart(forceStop)
  return queuedRestart.promise
}

// 系统挂起会带走 TUN 网卡上的路由和 DNS 劫持规则：唤醒后内核进程还在、HTTP 代理端口
// 也还在，但 TUN 的 DNS 劫持已经不响应（#1231 报告者用 dig 复现过），于是浏览器拿到真实
// 解析结果，表现为「挂久了就没网」（#159）。用户的手动解法是去 DNS 设置里存一次，
// 那条路径走的就是 mihomoHotReloadConfig ——内核侧 executor.ApplyConfig 会重跑
// updateDNS / updateTun / updateIPTables 并 resolver.ResetConnection()，规则随之重建。
// 这里在 resume 后自动做同一件事，省去用户手动开关。
async function reloadCoreAfterResume(): Promise<void> {
  if (!hasCoreProcess()) return
  const { tun } = await getControledMihomoConfig()
  if (!tun?.enable) return

  await mihomoHotReloadConfig()
  managerLogger.info('Reloaded core config after system resume')
}

export function handleSystemResume(): void {
  if (resumeReloadTimer) clearTimeout(resumeReloadTimer)
  // 唤醒瞬间物理网卡通常还没重新连上，auto-detect-interface 会认到错误的出口，
  // 等一小会儿再重载。
  resumeReloadTimer = setTimeout(() => {
    resumeReloadTimer = null
    reloadCoreAfterResume().catch((error) => {
      managerLogger.warn('Failed to reload core config after system resume', error)
    })
  }, resumeReloadDelay)
}

export function cancelSystemResumeReload(): void {
  if (!resumeReloadTimer) return
  clearTimeout(resumeReloadTimer)
  resumeReloadTimer = null
}

// 保持核心运行
export async function keepCoreAlive(): Promise<boolean> {
  try {
    const detachedViaHelper = await runCoreOperation(async () => {
      if (activeLease?.owner !== 'helper' || !activeLease.isRunning()) {
        return false
      }
      const detachedPid = activeLease.pid
      const detached = await activeLease.detach()
      if (detached) {
        stopCoreProcessAndStreams(true)
        managerLogger.info(
          `Core session detached in-place via helper on ${process.platform}, PID: ${detachedPid}`
        )
      }
      return detached
    })
    if (detachedViaHelper) return true

    await startCore(true)
    return (await activeLease?.detach()) ?? false
  } catch (e) {
    safeShowErrorBox('mihomo.error.coreStartFailed', `${e}`)
    return false
  }
}

// 退出但保持核心运行
export async function quitWithoutCore(): Promise<void> {
  managerLogger.info(`Starting lightweight mode on platform: ${process.platform}`)
  if (!(await keepCoreAlive())) return
  await startMonitor(true)
  const switchedToManual = switchPacSysProxyToManual().catch(async (error) => {
    await managerLogger.warn('Failed to switch PAC system proxy to manual', error)
    return false
  })
  // 排在前面的系统代理操作可能卡在 macOS helper 上，不让它无限期拖住退出
  if (await Promise.race([switchedToManual, delay(10000, false)])) {
    await managerLogger.info('PAC server stops with the main process, system proxy set to manual')
  }
  // 日志是异步追加写入的，app.exit() 会立即结束进程，不等写完最后几行就会丢失
  await managerLogger.info('Exiting main process, core will continue running in background')
  app.exit()
}

// 检查配置文件
async function checkProfile(
  current: string | undefined,
  core: string = 'mihomo',
  diffWorkDir: boolean = false,
  ageSecretKey?: string
): Promise<void> {
  await checkProfileConfig(
    diffWorkDir ? mihomoWorkConfigPath(current) : mihomoWorkConfigPath('work'),
    core,
    ageSecretKey
  )
}

export interface CheckProfileOptions {
  workDir?: string
  // 调用方的预算 signal：中止后校验子进程被终止，校验按失败处理（调用方不得再写入）
  signal?: AbortSignal
  // 校验子进程的硬上限（毫秒）：防止一次 `-t` 无限期占住调用方持有的锁
  timeoutMs?: number
}

export async function checkProfileConfig(
  configPath: string,
  core: string = 'mihomo',
  ageSecretKey?: string,
  opts: CheckProfileOptions = {}
): Promise<void> {
  const corePath = mihomoCorePath(core)
  await syncSmartModelToTestDir()

  try {
    await execFilePromise(
      corePath,
      ['-t', '-f', configPath, '-d', opts.workDir ?? mihomoTestDir()],
      {
        env: buildCoreEnv(undefined, ageSecretKey),
        signal: opts.signal,
        timeout: opts.timeoutMs
      }
    )
  } catch (error) {
    managerLogger.error('Profile check failed', error)

    if (error instanceof Error && 'stdout' in error) {
      const { stdout, stderr } = error as { stdout: string; stderr?: string }
      managerLogger.info('Profile check stdout', stdout)
      managerLogger.info('Profile check stderr', stderr)

      const errorLines = stdout
        .split('\n')
        .filter((line) => line.includes('level=error') || line.includes('error'))
        .map((line) => {
          if (line.includes('level=error')) {
            return line.split('level=error')[1]?.trim() || line
          }
          return line.trim()
        })
        .filter((line) => line.length > 0)

      if (errorLines.length === 0) {
        const allLines = stdout.split('\n').filter((line) => line.trim().length > 0)
        // 内核根本没能启动时（动态链接失败、缺符号、架构不匹配）只有 stderr 有内容，
        // stdout 为空，此前拼出来的是一句没有任何原因的“配置检查失败”。
        const detailLines =
          allLines.length > 0
            ? allLines
            : (stderr ?? '').split('\n').filter((line) => line.trim().length > 0)
        throw new Error(
          `${i18next.t('mihomo.error.profileCheckFailed')}:\n${detailLines.join('\n')}`
        )
      } else {
        throw new Error(
          `${i18next.t('mihomo.error.profileCheckFailed')}:\n${errorLines.join('\n')}`
        )
      }
    } else {
      throw new Error(`${i18next.t('mihomo.error.profileCheckFailed')}: ${error}`)
    }
  }
}

// 权限检查入口（从 permissions.ts 调用）
export async function checkAdminRestartForTun(): Promise<void> {
  await checkAdminRestartForTunWithRestart(restartCore)
}

function notifyTunConfigDisabled(): void {
  mainWindow?.webContents.send('controledMihomoConfigUpdated')
  ipcMain.emit('updateTrayMenu')
  ipcMain.emit('updateFloatingWindow')
  void import('../resolve/tray').then(({ updateTrayIcon }) => updateTrayIcon()).catch(() => {})
}

export async function uninstallTunService(): Promise<void> {
  if (process.platform !== 'linux') return
  const { tun } = await getControledMihomoConfig()
  const wasRunning = hasCoreProcess()

  isUninstallingService = true
  try {
    await uninstallLinuxTunService()
    if (tun?.enable) {
      await patchControledMihomoConfig({ tun: { enable: false } }, { skipHotPatch: true })
      notifyTunConfigDisabled()
    }
  } finally {
    isUninstallingService = false
  }

  if (pendingRestart) {
    await pendingRestart
  } else if (activeLease?.owner === 'helper' || (wasRunning && !hasCoreProcess())) {
    await restartCore()
  }
}
