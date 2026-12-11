import { ChildProcess, execFile, spawn } from 'child_process'
import { randomUUID } from 'crypto'
import { readFile, mkdir, rm, writeFile } from 'fs/promises'
import { promisify } from 'util'
import { setTimeout as delay } from 'timers/promises'
import path from 'path'
import os from 'os'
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
import { parseAgeSecretKeys } from '../utils/age'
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
import { controllerCliArgs, formatControllerEndpoint, type ControllerEndpoint } from './controller'
import { generateProfile } from './factory'
import { syncControlDnsAfterApply, type DnsOverrideGuardResult } from './dnsOverrideGuard'
import { syncSmartModelToTestDir } from './smartModel'
import {
  checkAdminRestartForTun as checkAdminRestartForTunWithRestart,
  getSessionAdminStatus,
  setStopCoreBeforeAdminRestart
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
  manualGrantCorePermition
} from './permissions'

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
const coreProcessNames = ['mihomo', 'mihomo-alpha', 'mihomo-smart'] as const
const tailscaleAuthNotificationKeyPrefix = 'tailscale-auth:'

// 核心进程状态
interface CoreProcessWatchdog {
  process: ChildProcess
  corePid: number
}

interface TunErrorHandler {
  handle: (line: string) => Promise<void>
  dispose: () => void
}

let child: ChildProcess | null = null
let coreProcessWatchdog: CoreProcessWatchdog | null = null
let activeOutputSession: CoreOutputSession | null = null
let activeControllerEndpoint: ControllerEndpoint | null = null
let isRestarting = false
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

type CoreStartupMode = 'log' | 'post-up'

interface CoreStartupHook {
  hookDir: string
  upFile: string
  upFileName: string
  postUpCommand: string
  postDownCommand: string
}

interface CoreHookWaiter {
  promise: Promise<void>
  attachProcess: (process: ChildProcess) => void
}

export function hasCoreProcess(): boolean {
  return Boolean(child && !child.killed && child.exitCode === null && child.signalCode === null)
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

function stopCoreProcessWatchdog(corePid?: number): void {
  const watchdog = coreProcessWatchdog
  if (!watchdog || (corePid !== undefined && watchdog.corePid !== corePid)) return

  coreProcessWatchdog = null
  if (watchdog.process.pid) {
    try {
      process.kill(-watchdog.process.pid, 'SIGKILL')
    } catch {
      // The watchdog has already exited.
    }
  }
  watchdog.process.stdin?.destroy()
}

function startCoreProcessWatchdog(proc: ChildProcess, detached: boolean): void {
  if (process.platform !== 'linux' || detached || !proc.pid) return

  stopCoreProcessWatchdog()

  const corePid = proc.pid
  const watchdogProcess = spawn(
    'sh',
    ['-c', 'cat >/dev/null; kill -9 "$1" 2>/dev/null', 'mihomo-core-watchdog', `${corePid}`],
    {
      stdio: ['pipe', 'ignore', 'ignore'],
      detached: true
    }
  )
  coreProcessWatchdog = { process: watchdogProcess, corePid }

  const watchdogStdin = watchdogProcess.stdin as typeof watchdogProcess.stdin & {
    unref?: () => void
  }
  watchdogStdin.unref?.()
  watchdogProcess.unref()

  watchdogProcess.once('error', (error) => {
    if (coreProcessWatchdog?.process === watchdogProcess) {
      coreProcessWatchdog = null
    }
    watchdogProcess.stdin.destroy()
    managerLogger.warn('Failed to start core process watchdog', error)
  })
  watchdogProcess.once('exit', (code, signal) => {
    if (coreProcessWatchdog?.process !== watchdogProcess) return

    coreProcessWatchdog = null
    managerLogger.warn(
      `Core process watchdog exited unexpectedly, code: ${code}, signal: ${signal}`
    )
  })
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
  let attachedProcess: ChildProcess | undefined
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
    if (attachedProcess) {
      attachedProcess.off('close', handleClose)
      attachedProcess = undefined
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

  const handleClose = (code: number | null, signal: NodeJS.Signals | null): void => {
    complete(new Error(`Core startup failed before post-up, code: ${code}, signal: ${signal}`))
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
    attachProcess: (process) => {
      attachedProcess = process
      attachedProcess.once('close', handleClose)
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

  // 内核自我升级会在自身所在目录建 meta-update：随包内核在 sidecar，指定版本内核在数据目录
  coreWatcher = chokidar.watch(
    [path.join(mihomoCoreDir(), 'meta-update'), path.join(specificCoreDir(), 'meta-update')],
    {}
  )
  coreWatcher.on('unlinkDir', async () => {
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

  const uid = process.getuid?.() || 'unknown'
  const processId = process.pid
  return { type: 'unix', socketPath: `/tmp/mihomo-party-${uid}-${processId}.sock` }
}

export const getMihomoControllerEndpoint = (): ControllerEndpoint => {
  return activeControllerEndpoint ?? buildDirectControllerEndpoint()
}

export const setActiveControllerEndpoint = (endpoint: ControllerEndpoint | null): void => {
  activeControllerEndpoint = endpoint
}

// 动态生成 IPC 路径（兼容旧调用方）
export const getMihomoIpcPath = (): string => {
  const endpoint = getMihomoControllerEndpoint()
  if (endpoint.type === 'unix') return endpoint.socketPath
  if (endpoint.type === 'pipe') return endpoint.pipePath
  return `${endpoint.host}:${endpoint.port}`
}

// 核心配置接口
interface CoreConfig {
  corePath: string
  workDir: string
  safePath?: string
  controllerEndpoint: ControllerEndpoint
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

function buildCoreEnv(safePath?: string, ageSecretKey?: string): NodeJS.ProcessEnv {
  const env = { ...process.env }
  const normalizedAgeSecretKey = parseAgeSecretKeys(ageSecretKey).join('\n')
  if (normalizedAgeSecretKey) {
    env.CLASH_AGE_SECRET_KEY = normalizedAgeSecretKey
  }
  if (!safePath) return env

  const existingSafePaths = env.SAFE_PATHS?.split(path.delimiter).filter(Boolean) ?? []
  env.SAFE_PATHS = existingSafePaths.includes(safePath)
    ? existingSafePaths.join(path.delimiter)
    : [...existingSafePaths, safePath].join(path.delimiter)
  return env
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

  const startupMode: CoreStartupMode = coreStartupMode === 'post-up' ? 'post-up' : 'log'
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
  activeControllerEndpoint = controllerEndpoint
  managerLogger.info(`Using controller endpoint: ${formatControllerEndpoint(controllerEndpoint)}`)

  if (controllerEndpoint.type === 'pipe') {
    await validateWindowsPipeAccess(controllerEndpoint.pipePath)
  }

  const startupHook =
    !detached && startupMode === 'post-up' ? await createCoreStartupHook() : undefined

  return {
    corePath: mihomoCorePath(core),
    workDir: diffWorkDir ? mihomoProfileWorkDir(current) : mihomoWorkDir(),
    safePath: diffWorkDir ? mihomoWorkDir() : undefined,
    controllerEndpoint,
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

// 启动核心进程
function spawnCoreProcess(config: CoreConfig): ChildProcess {
  const {
    corePath,
    workDir,
    safePath,
    controllerEndpoint,
    cpuPriority,
    ageSecretKey,
    detached,
    startupMode,
    startupHook
  } = config

  const args = ['-d', workDir, ...controllerCliArgs(controllerEndpoint)]
  if (startupHook) {
    args.push('-post-up', startupHook.postUpCommand, '-post-down', startupHook.postDownCommand)
    managerLogger.info(`Core startup mode: post-up, post-up command: ${startupHook.postUpCommand}`)
  } else if (!detached) {
    managerLogger.info(`Core startup mode: ${startupMode}`)
  }

  const proc = spawn(corePath, args, {
    detached,
    stdio: detached ? 'ignore' : undefined,
    env: buildCoreEnv(safePath, ageSecretKey)
  })

  if (process.platform === 'win32' && proc.pid) {
    os.setPriority(
      proc.pid,
      os.constants.priority[cpuPriority as keyof typeof os.constants.priority]
    )
  }

  return proc
}

export interface CompleteCoreStartupOptions {
  restoreLogLevel?: boolean
}

// 内核就绪后的收尾。Gist 同步要经本地代理请求 GitHub 两次，慢的时候要好几秒，而界面刷新并不依赖它：
// 日志级别恢复后就通知界面，不再等同步完成，否则切换订阅后代理组会一直停在旧订阅上。
export async function completeCoreStartup(
  logLevel: LogLevel,
  options: CompleteCoreStartupOptions = {}
): Promise<void> {
  const { restoreLogLevel = true } = options
  const gistSync = uploadRuntimeConfigIfChanged().catch((error) => {
    managerLogger.warn('Failed to sync runtime config to Gist', error)
  })
  try {
    if (restoreLogLevel) {
      await patchMihomoConfig({ 'log-level': logLevel })
    }
  } finally {
    mainWindow?.webContents.send('groupsUpdated')
    mainWindow?.webContents.send('rulesUpdated')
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
  proc: ChildProcess,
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
  let apiStreamsPromise: Promise<void> | null = null
  let resolveCompletionPromise!: () => void
  const completionPromise = new Promise<void>((res) => {
    resolveCompletionPromise = res
  })

  const startupTimer =
    startupMode === 'log'
      ? setTimeout(() => {
          rejectStartup(new Error(`Timed out waiting for core API readiness: ${coreHookTimeout}ms`))
        }, coreHookTimeout)
      : undefined

  const isCurrentAttemptActive = (): boolean =>
    child === proc && coreOperationPhase !== 'shutting-down'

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
    detachOutputSession()
    if (child === proc) {
      child = null
      activeControllerEndpoint = null
      proc.kill('SIGTERM')
      stopCoreProcessWatchdog(proc.pid)
    }
    reject(reason)
  }

  const startMihomoApiStreams = async (): Promise<void> => {
    await waitForCoreReady()
    if (!isCurrentAttemptActive()) return
    await getAxios(true)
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

  proc.once('error', (error) => {
    managerLogger.error('Core process error', error)
    rejectStartup(new Error(`Failed to start core process: ${error.message}`))
  })

  activeTunErrorHandler?.dispose()
  const tunErrorHandler = createTunErrorHandler(isCurrentAttemptActive)
  activeTunErrorHandler = tunErrorHandler

  proc.on('close', async (code, signal) => {
    detachOutputSession()
    tunErrorHandler.dispose()
    if (activeTunErrorHandler === tunErrorHandler) {
      activeTunErrorHandler = null
    }
    managerLogger.info(`Core closed, code: ${code}, signal: ${signal}`)
    stopCoreProcessWatchdog(proc.pid)

    if (child === proc) {
      child = null
      activeControllerEndpoint = null
    }

    if (coreOperationPhase === 'shutting-down') {
      rejectStartup(new Error('Core closed because the application is shutting down'))
      return
    }

    if (isRestarting) {
      managerLogger.info('Core closed during restart, skipping auto-restart')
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
  })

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

    void (async () => {
      try {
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
        await completeCoreStartup(targetLevel, { restoreLogLevel: shouldRestoreLogLevel })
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

    if (startupMode === 'post-up') {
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
      apiStreamsPromise = startMihomoApiStreams()
      apiStreamsPromise.catch((error) => {
        managerLogger.warn('Failed to start Mihomo API streams', error)
      })
    }

    maybeRunLogStartupCompletion()
  }

  proc.stdout?.on('data', (data: Buffer | string) => {
    outputSession.pushChunk('stdout', data)
  })
  proc.stderr?.on('data', (data: Buffer | string) => {
    outputSession.pushChunk('stderr', data)
  })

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

  cancelActiveStartup = (reason) => rejectStartup(reason)
}

interface CoreStartAttempt {
  readiness: Promise<Promise<void>[]>
}

async function startCoreInternal(detached = false, skipStop = false): Promise<CoreStartAttempt> {
  ensureNotShuttingDown()
  clearTailscaleAuthNotifications()
  const config = await prepareCore(detached, skipStop)
  ensureNotShuttingDown()
  const hookWaiter = config.startupHook ? createCoreHookWaiter(config.startupHook) : undefined
  const proc = spawnCoreProcess(config)
  hookWaiter?.attachProcess(proc)
  child = proc
  startCoreProcessWatchdog(proc, detached)

  if (detached) {
    managerLogger.info(
      `Core process detached successfully on ${process.platform}, PID: ${proc.pid}`
    )
    proc.unref()
    return { readiness: Promise.resolve([new Promise(() => {})]) }
  }

  const readiness = new Promise<Promise<void>[]>((resolve, reject) => {
    setupCoreListeners(proc, config, hookWaiter, resolve, reject)
  }).then(async (value) => {
    // API 就绪后同步本次 DNS 保护结果。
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

  return {
    readiness
  }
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
export function startCoreForStartup(): Promise<Promise<void>[]> {
  if (coreOperationPhase === 'blocked') {
    throw new Error('Core startup is unavailable because startup safety checks did not pass')
  }
  ensureNotShuttingDown()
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

  const stoppedChild = stopCoreProcessAndStreams(cancelStartup)

  try {
    await ensureCoreProcessExited(stoppedChild)
  } catch (error) {
    managerLogger.error(
      `Core PID ${stoppedChild?.pid ?? 'unknown'} refused to exit within ${coreShutdownTimeout}ms`,
      error
    )
  }

  await cleanupStoppedCoreResources()
}

function stopCoreProcessAndStreams(
  cancelStartup = true,
  keepWatchdog = false
): ChildProcess | null {
  if (cancelStartup) {
    cancelActiveStartup?.(new Error('Core startup was cancelled by a stop request'))
    cancelActiveStartup = null
  }
  const stoppedChild = child
  if (child) {
    child.removeAllListeners()
    try {
      child.kill('SIGINT')
    } catch (error) {
      managerLogger.warn(`Failed to send SIGINT to core PID ${child.pid ?? 'unknown'}`, error)
    }
    child = null
  }
  activeControllerEndpoint = null

  if (!keepWatchdog) stopCoreProcessWatchdog()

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

  return stoppedChild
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
  const stoppedChild = stopCoreProcessAndStreams(true, true)
  await Promise.allSettled([
    recoverDNS({ force: true, timeout: 750 }),
    cleanupStoppedCoreResources(),
    // 确认退出后才撤 watchdog；确认失败时留着它，让它在主进程退出时补 kill -9。
    ensureCoreProcessExited(stoppedChild).then(() => stopCoreProcessWatchdog(stoppedChild?.pid))
  ])
}

setStopCoreBeforeAdminRestart(stopCore)

async function ensureCoreProcessExited(proc: ChildProcess | null): Promise<void> {
  if (!proc) return

  const waitForExit = async (): Promise<boolean> => {
    const deadline = Date.now() + coreShutdownTimeout
    while (proc.exitCode === null && proc.signalCode === null && Date.now() < deadline) {
      await delay(50)
    }
    return proc.exitCode !== null || proc.signalCode !== null
  }

  if (await waitForExit()) return
  managerLogger.warn(`Core PID ${proc.pid ?? 'unknown'} did not exit after SIGINT; sending SIGKILL`)
  proc.kill('SIGKILL')
  if (!(await waitForExit())) {
    throw new Error(`Core PID ${proc.pid ?? 'unknown'} is still running after SIGKILL`)
  }
}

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
    await startCore(true)
    if (child?.pid) {
      await writeFile(path.join(dataDir(), 'core.pid'), child.pid.toString())
    }
    return Boolean(child?.pid)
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
