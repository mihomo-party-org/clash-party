import { exec, execFile } from 'child_process'
import { existsSync } from 'fs'
import {
  chmod,
  constants as fsConstants,
  copyFile,
  lstat,
  readFile,
  rename,
  rm,
  stat
} from 'fs/promises'
import path from 'path'
import { setTimeout as delay } from 'timers/promises'
import { promisify } from 'util'
import { app, dialog, ipcMain } from 'electron'
import i18next from '../../shared/i18n'
import { getAppConfig, getControledMihomoConfig, patchControledMihomoConfig } from '../config'
import { checkAutoRun, enableAutoRun } from '../sys/autoRun'
import { disableSysProxySync } from '../sys/sysproxy'
import {
  dataDir,
  linuxHelperPath,
  mihomoCoreDir,
  mihomoCorePath,
  specificCoreDir
} from '../utils/dirs'
import { managerLogger } from '../utils/logger'
import { mainWindow } from '../window'
import { checkAdminPrivileges } from './admin'
import { defaultHelperClient, type HelperCoreName } from './helperClient'
import {
  BLESSED_HELPER_PATH,
  blessedCorePath,
  isBinaryBlessed,
  isRootOwnedSecureBinary,
  runElevatedLinuxCommand
} from './linuxElevation'
import { isInaccessibleCoreProcess, parseWindowsCorePids } from './process'

const execPromise = promisify(exec)
const execFilePromise = promisify(execFile)

// 内核名称白名单：随包内核位于 sidecar，mihomo-specific 在 systemd 服务模式下经授权暂存至 /var/lib/clash-party/cores
export const ALLOWED_CORES = ['mihomo', 'mihomo-alpha', 'mihomo-smart', 'mihomo-specific'] as const
type AllowedCore = (typeof ALLOWED_CORES)[number]
type StopCoreBeforeAdminRestart = (force?: boolean) => Promise<void>

// 管理员重启时传给新实例的参数：发起重启的旧实例的 PID
const ADMIN_RESTART_WAIT_PID_ARG = '--admin-restart-wait-pid='
// 旧实例停止 Core 最多需要几秒，超时后照常启动
const ADMIN_RESTART_WAIT_TIMEOUT = 10000
// 枚举全部进程的 tasklist 在开机或繁忙时可能要 3 秒以上，超时就漏掉提权内核（#2322）
const WINDOWS_PROCESS_SCAN_TIMEOUT = 10000

let stopCoreBeforeAdminRestart: StopCoreBeforeAdminRestart | null = null

export function setStopCoreBeforeAdminRestart(stopCore: StopCoreBeforeAdminRestart): void {
  stopCoreBeforeAdminRestart = stopCore
}

export function isValidCoreName(core: string): core is AllowedCore & HelperCoreName {
  return ALLOWED_CORES.includes(core as AllowedCore)
}

export function validateCorePath(corePath: string): void {
  if (corePath.includes('..')) {
    throw new Error('Invalid core path: directory traversal detected')
  }

  const dangerousChars = /[;&|`$(){}[\]<>'"\\]/
  if (dangerousChars.test(path.basename(corePath))) {
    throw new Error('Invalid core path: contains dangerous characters')
  }

  const normalizedPath = path.normalize(path.resolve(corePath))
  const allowedDirs = [mihomoCoreDir(), specificCoreDir()].map((dir) =>
    path.normalize(path.resolve(dir))
  )

  const inAllowedDir = allowedDirs.some(
    (dir) => normalizedPath.startsWith(dir + path.sep) || normalizedPath === dir
  )
  if (!inAllowedDir) {
    throw new Error('Invalid core path: not in expected directory')
  }
}

function shellEscape(arg: string): string {
  return "'" + arg.replace(/'/g, "'\\''") + "'"
}

// 会话管理员状态缓存
let sessionAdminStatus: boolean | null = null

export async function initAdminStatus(): Promise<void> {
  if (process.platform === 'win32' && sessionAdminStatus === null) {
    sessionAdminStatus = await checkAdminPrivileges().catch(() => false)
  }
}

export function getSessionAdminStatus(): boolean {
  if (process.platform !== 'win32') {
    return true
  }
  return sessionAdminStatus ?? false
}

export { checkAdminPrivileges } from './admin'

async function isSetuidRoot(corePath: string): Promise<boolean> {
  try {
    const stats = await stat(corePath)
    return (stats.mode & 0o4000) !== 0 && stats.uid === 0
  } catch {
    return false
  }
}

export type LinuxTunMode = 'service' | 'unsupported'

export interface TunElevationStatus {
  platform: NodeJS.Platform
  core: string
  mode: 'service' | 'setuid' | 'admin' | 'unsupported'
  authorized: boolean
  serviceReady?: boolean
}

export function resolveLinuxTunMode(core: string): LinuxTunMode {
  return isValidCoreName(core) && existsSync('/run/systemd/system') ? 'service' : 'unsupported'
}

async function inspectLinuxServiceState(
  core: AllowedCore & HelperCoreName,
  corePath: string
): Promise<{
  helperSource: string
  targetHelper: string
  systemHelper: boolean
  helperInstalled: boolean
  serviceReady: boolean
  coreAuthorized: boolean
}> {
  const helperSource = linuxHelperPath()
  const systemHelper = await isRootOwnedSecureBinary(helperSource)
  const targetHelper = systemHelper ? helperSource : BLESSED_HELPER_PATH
  const helperInstalled = systemHelper || (await isBinaryBlessed(helperSource, BLESSED_HELPER_PATH))
  const [serviceReady, coreAuthorized] = await Promise.all([
    helperInstalled ? defaultHelperClient.isReady(targetHelper) : Promise.resolve(false),
    systemHelper && core !== 'mihomo-specific'
      ? isRootOwnedSecureBinary(corePath)
      : isBinaryBlessed(corePath, blessedCorePath(core))
  ])
  return {
    helperSource,
    targetHelper,
    systemHelper,
    helperInstalled,
    serviceReady,
    coreAuthorized
  }
}

export async function isLinuxServiceCoreAuthorized(
  core: string,
  corePath: string
): Promise<boolean> {
  if (!isValidCoreName(core)) return false
  const { serviceReady, coreAuthorized } = await inspectLinuxServiceState(core, corePath)
  return serviceReady && coreAuthorized
}

let syncUpgradeQueue: Promise<void> = Promise.resolve()
let upgradeTempSeq = 0

async function runBlessedCoreSync(): Promise<void> {
  if (process.platform !== 'linux') return
  const { core = 'mihomo' } = await getAppConfig()
  if (!isValidCoreName(core)) return
  const userPath = mihomoCorePath(core)
  const blessedPath = blessedCorePath(core)
  if (
    (await isRootOwnedSecureBinary(userPath)) ||
    !(await isRootOwnedSecureBinary(blessedPath)) ||
    (await isBinaryBlessed(userPath, blessedPath))
  ) {
    return
  }
  const st = await lstat(userPath).catch(() => null)
  const currentUid = process.getuid?.()
  if (
    !st ||
    !st.isFile() ||
    st.isSymbolicLink() ||
    (typeof currentUid === 'number' && st.uid !== currentUid)
  ) {
    return
  }
  const tmpPath = `${userPath}.upgrade-${process.pid}-${++upgradeTempSeq}`
  try {
    await copyFile(blessedPath, tmpPath, fsConstants.COPYFILE_EXCL)
    await chmod(tmpPath, 0o755)
    await rename(tmpPath, userPath)
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw error
  }
}

export function syncUpgradedBlessedCore(): Promise<void> {
  const next = syncUpgradeQueue.then(runBlessedCoreSync, runBlessedCoreSync)
  syncUpgradeQueue = next.then(
    () => undefined,
    () => undefined
  )
  return next
}

export async function checkMihomoCorePermissions(): Promise<boolean> {
  const { core = 'mihomo' } = await getAppConfig()
  const corePath = mihomoCorePath(core)

  try {
    if (process.platform === 'win32') {
      return await checkAdminPrivileges()
    }

    if (process.platform === 'darwin') {
      return await isSetuidRoot(corePath)
    }

    if (process.platform === 'linux') {
      return (
        resolveLinuxTunMode(core) === 'service' &&
        (await isLinuxServiceCoreAuthorized(core, corePath))
      )
    }
  } catch {
    return false
  }

  return false
}

export async function checkHighPrivilegeCore(): Promise<boolean> {
  try {
    const { core = 'mihomo' } = await getAppConfig()
    const corePath = mihomoCorePath(core)

    managerLogger.info(`Checking high privilege core: ${corePath}`)

    if (process.platform === 'win32') {
      if (!existsSync(corePath)) {
        managerLogger.info('Core file does not exist')
        return false
      }

      if (await checkElevatedPidFileCore()) {
        managerLogger.info('Found high privilege core left by lightweight mode')
        return true
      }

      const hasHighPrivilegeProcess = await checkHighPrivilegeMihomoProcess()
      if (hasHighPrivilegeProcess) {
        managerLogger.info('Found high privilege mihomo process running')
        return true
      }

      const isAdmin = await checkAdminPrivileges()
      managerLogger.info(`Current process admin privileges: ${isAdmin}`)
      return isAdmin
    }

    if (process.platform === 'darwin' || process.platform === 'linux') {
      managerLogger.info('Non-Windows platform, skipping high privilege core check')
      return false
    }
  } catch (error) {
    managerLogger.error('Failed to check high privilege core', error)
    return false
  }

  return false
}

// 轻量模式会把后台内核的 PID 写进 core.pid。只查这一个 PID，不依赖枚举全部进程，任务列表超时时也能认出来
async function checkElevatedPidFileCore(): Promise<boolean> {
  const pidString = await readFile(path.join(dataDir(), 'core.pid'), 'utf-8').catch(() => '')
  const pid = parseInt(pidString.trim(), 10)
  if (isNaN(pid)) return false
  return isInaccessibleCoreProcess(pid)
}

async function checkHighPrivilegeMihomoProcess(): Promise<boolean> {
  const mihomoExecutables =
    process.platform === 'win32'
      ? ['mihomo.exe', 'mihomo-alpha.exe', 'mihomo-smart.exe']
      : ['mihomo', 'mihomo-alpha', 'mihomo-smart']

  try {
    if (process.platform === 'win32') {
      let stdout = ''
      try {
        const result = await execFilePromise('tasklist', ['/FO', 'CSV', '/NH'], {
          windowsHide: true,
          timeout: WINDOWS_PROCESS_SCAN_TIMEOUT,
          maxBuffer: 4 * 1024 * 1024
        })
        stdout = result.stdout
      } catch (error) {
        managerLogger.error('Failed to list processes via tasklist', error)
        return false
      }

      // 只检查本会话和服务会话里的内核，其他已登录用户的内核不算
      const candidatePids = parseWindowsCorePids(stdout)

      if (candidatePids.length === 0) {
        managerLogger.info('No mihomo processes found running')
        return false
      }

      managerLogger.info(`Found ${candidatePids.length} mihomo processes running`)

      const pidArgs = candidatePids.join(',')
      try {
        const { stdout: processInfo } = await execFilePromise(
          'powershell',
          [
            '-NoProfile',
            '-Command',
            `Get-Process -Id ${pidArgs} -ErrorAction SilentlyContinue | Select-Object Name,Id,Path | ConvertTo-Json -Compress`
          ],
          { windowsHide: true, timeout: WINDOWS_PROCESS_SCAN_TIMEOUT, maxBuffer: 4 * 1024 * 1024 }
        )

        if (!processInfo.trim()) return false

        const parsed = JSON.parse(processInfo)
        const list = Array.isArray(parsed) ? parsed : [parsed]
        for (const proc of list) {
          if (
            proc &&
            typeof proc.Name === 'string' &&
            proc.Name.toLowerCase().includes('mihomo') &&
            proc.Path === null
          ) {
            return true
          }
        }
      } catch (error) {
        managerLogger.info('PowerShell process inspection failed', error)
      }
    } else {
      let foundProcesses = false

      for (const executable of mihomoExecutables) {
        try {
          const { stdout } = await execPromise(`ps aux | grep ${executable} | grep -v grep`)
          const lines = stdout
            .split('\n')
            .filter((line) => line.trim() && line.includes(executable))

          if (lines.length > 0) {
            foundProcesses = true
            managerLogger.info(`Found ${lines.length} ${executable} processes running`)

            for (const line of lines) {
              const parts = line.trim().split(/\s+/)
              if (parts.length >= 1) {
                const user = parts[0]
                managerLogger.info(`${executable} process running as user: ${user}`)

                if (user === 'root') {
                  return true
                }
              }
            }
          }
        } catch {
          // ignore
        }
      }

      if (!foundProcesses) {
        managerLogger.info('No mihomo processes found running')
      }
    }
  } catch (error) {
    managerLogger.error('Failed to check high privilege mihomo process', error)
  }

  return false
}

export async function grantTunPermissions(): Promise<void> {
  const { core = 'mihomo' } = await getAppConfig()

  if (!isValidCoreName(core)) {
    throw new Error(`Invalid core name: ${core}. Allowed values: ${ALLOWED_CORES.join(', ')}`)
  }

  const corePath = mihomoCorePath(core)
  validateCorePath(corePath)

  // macOS 安装包已经把内核设为 setuid root，而系统不允许修改 App 包内的文件（root 也不行），
  // 再执行 chown 只会报 Operation not permitted
  if (process.platform === 'darwin') {
    if (await isSetuidRoot(corePath)) {
      managerLogger.info('Core is already setuid root, skipping permission grant')
      return
    }
    const escapedPath = shellEscape(corePath)
    const script = `do shell script "chown root:admin ${escapedPath} && chmod +sx ${escapedPath}" with administrator privileges`
    await execFilePromise('osascript', ['-e', script])
    return
  }

  if (process.platform === 'linux') {
    if (resolveLinuxTunMode(core) === 'unsupported') {
      throw new Error(i18next.t('tun.error.linuxSystemdRequired'))
    }

    const state = await inspectLinuxServiceState(core, corePath)
    if (state.serviceReady && state.coreAuthorized) return

    if (state.systemHelper && core !== 'mihomo-specific' && !state.coreAuthorized) {
      throw new Error(`Bundled core binary is not root-owned and secure: ${corePath}`)
    }
    if (!state.coreAuthorized && !existsSync(corePath)) {
      throw new Error(`Core binary does not exist: ${corePath}`)
    }

    if (state.serviceReady) {
      await runElevatedLinuxCommand(state.targetHelper, ['authorize-core', core, corePath])
    } else {
      if (!state.systemHelper && !existsSync(state.helperSource)) {
        throw new Error(`Linux TUN helper binary does not exist: ${state.helperSource}`)
      }
      const coreArgs = state.coreAuthorized ? [] : ['--core', core, corePath]
      await runElevatedLinuxCommand(state.helperSource, ['install', ...coreArgs])
    }

    const next = await inspectLinuxServiceState(core, corePath)
    if (!next.helperInstalled) {
      throw new Error('Failed to verify staged Linux TUN helper binary')
    }
    if (!next.coreAuthorized) {
      throw new Error(`Failed to verify authorized core binary: ${core}`)
    }
    if (next.serviceReady) return

    const deadline = Date.now() + 6000
    while (Date.now() < deadline) {
      if (await defaultHelperClient.isReady(state.targetHelper)) return
      await delay(150)
    }
    throw new Error('Linux TUN helper service did not become ready after installation')
  }

  if (process.platform === 'win32') {
    throw new Error('Windows platform requires running as administrator')
  }
}

export async function getTunElevationStatus(): Promise<TunElevationStatus> {
  const { core = 'mihomo' } = await getAppConfig()
  const corePath = mihomoCorePath(core)

  if (process.platform === 'win32') {
    const authorized = await checkAdminPrivileges().catch(() => false)
    return { platform: 'win32', core, mode: 'admin', authorized }
  }

  if (process.platform === 'darwin') {
    const authorized = await isSetuidRoot(corePath)
    return { platform: 'darwin', core, mode: 'setuid', authorized }
  }

  if (process.platform === 'linux') {
    if (resolveLinuxTunMode(core) === 'service' && isValidCoreName(core)) {
      const state = await inspectLinuxServiceState(core, corePath)
      return {
        platform: 'linux',
        core,
        mode: 'service',
        authorized: state.serviceReady && state.coreAuthorized,
        serviceReady: state.serviceReady
      }
    }
    return {
      platform: 'linux',
      core,
      mode: 'unsupported',
      authorized: false,
      serviceReady: false
    }
  }

  return { platform: process.platform, core, mode: 'unsupported', authorized: false }
}

export async function uninstallTunService(): Promise<void> {
  if (process.platform !== 'linux') return
  const helperPath = linuxHelperPath()
  const targetHelper = (await isRootOwnedSecureBinary(helperPath))
    ? helperPath
    : (await isRootOwnedSecureBinary(BLESSED_HELPER_PATH))
      ? BLESSED_HELPER_PATH
      : null
  if (!targetHelper) {
    throw new Error('Cannot uninstall TUN service from an untrusted helper binary path')
  }
  await runElevatedLinuxCommand(targetHelper, ['uninstall'])
}

export async function restartAsAdmin(forTun: boolean = true): Promise<void> {
  if (process.platform !== 'win32') {
    throw new Error('This function is only available on Windows')
  }

  const quote = (value: string): string => `'${value.replace(/'/g, "''")}'`
  const args = process.argv
    .slice(1)
    .filter(
      (arg) => arg !== '--admin-restart-for-tun' && !arg.startsWith(ADMIN_RESTART_WAIT_PID_ARG)
    )
  // 新实例在本进程退出前就会启动，带上本进程的 PID，让它等本进程退出、释放单实例锁后再继续
  const restartArgs = [
    ...args,
    ...(forTun ? ['--admin-restart-for-tun'] : []),
    `${ADMIN_RESTART_WAIT_PID_ARG}${process.pid}`
  ]

  // UAC 要趁应用还在前台时请求：应用退出后再请求，Windows 会当作后台请求，只在任务栏闪烁。
  // 用户拒绝时 Start-Process 报错，退出码为 1。
  const script = `try { Start-Process -FilePath ${quote(process.execPath)} -ArgumentList ${restartArgs.map(quote).join(', ')} -Verb RunAs -ErrorAction Stop } catch { exit 1 }`

  managerLogger.info('Requesting admin rights for restart with script', script)
  try {
    await execFilePromise('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true
    })
  } catch (error) {
    managerLogger.warn('Admin restart was cancelled or failed', error)
    throw new Error('Administrator permission was not granted')
  }

  // 用户已同意，新实例正在等本进程退出。先停止 Core，避免新旧进程冲突
  try {
    managerLogger.info('Stopping core before admin restart...')
    await stopCoreBeforeAdminRestart?.(true)
  } catch (error) {
    managerLogger.warn('Failed to stop core before restart:', error)
  }

  // app.exit() 会跳过 before-quit 清理，系统代理会一直指向已停止的 Core；先关掉，新实例启动后会重新开启
  disableSysProxySync()
  managerLogger.info('Admin rights granted, quitting app for restart')
  app.exit(0)
}

// 以管理员身份重启时，新实例在旧实例退出前就已启动。申请单实例锁之前先等旧实例退出，否则新实例会直接退出
export function waitForAdminRestartSource(): void {
  if (process.platform !== 'win32') return

  const arg = process.argv.find((value) => value.startsWith(ADMIN_RESTART_WAIT_PID_ARG))
  const pid = Number(arg?.slice(ADMIN_RESTART_WAIT_PID_ARG.length))
  if (!Number.isInteger(pid) || pid <= 0) return

  const deadline = Date.now() + ADMIN_RESTART_WAIT_TIMEOUT
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      // ESRCH 表示进程已退出；其他错误（如无权访问）说明进程还在
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
    }
    sleepSync(100)
  }
}

function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // 个别环境不允许在主线程阻塞等待，退回忙等
    const end = Date.now() + ms
    while (Date.now() < end);
  }
}

export async function requestTunPermissions(): Promise<void> {
  if (process.platform === 'win32') {
    await restartAsAdmin()
  } else {
    const hasPermissions = await checkMihomoCorePermissions()
    if (!hasPermissions) {
      await grantTunPermissions()
    }
  }
}

export async function showTunPermissionDialog(): Promise<boolean> {
  managerLogger.info('Preparing TUN permission dialog...')

  const title = i18next.t('tun.permissions.title') || '需要管理员权限'
  const message =
    i18next.t('tun.permissions.message') ||
    '启用 TUN 模式需要管理员权限，是否现在重启应用获取权限？'
  const confirmText = i18next.t('common.confirm') || '确认'
  const cancelText = i18next.t('common.cancel') || '取消'

  const choice = dialog.showMessageBoxSync({
    type: 'warning',
    title,
    message,
    buttons: [confirmText, cancelText],
    defaultId: 0,
    cancelId: 1
  })

  managerLogger.info(`TUN permission dialog choice: ${choice}`)
  return choice === 0
}

export async function showErrorDialog(title: string, message: string): Promise<void> {
  const okText = i18next.t('common.confirm') || '确认'

  dialog.showMessageBoxSync({
    type: 'error',
    title,
    message,
    buttons: [okText],
    defaultId: 0
  })
}

export async function validateTunPermissionsOnStartup(
  _restartCore: () => Promise<void>,
  options: { skipHotPatch?: boolean } = {}
): Promise<void> {
  const { tun } = await getControledMihomoConfig()

  if (!tun?.enable) {
    return
  }

  const hasPermissions = await checkMihomoCorePermissions()

  if (!hasPermissions) {
    // 启动时没有权限，静默禁用 TUN，不弹窗打扰用户
    managerLogger.warn(
      'TUN is enabled but insufficient permissions detected, auto-disabling TUN...'
    )
    await patchControledMihomoConfig({ tun: { enable: false } }, options)

    mainWindow?.webContents.send('controledMihomoConfigUpdated')
    ipcMain.emit('updateTrayMenu')
    void import('../resolve/tray').then(({ updateTrayIcon }) => updateTrayIcon()).catch(() => {})

    managerLogger.info('TUN auto-disabled due to insufficient permissions on startup')
  } else {
    managerLogger.info('TUN permissions validated successfully')
  }
}

export async function checkAdminRestartForTun(restartCore: () => Promise<void>): Promise<void> {
  if (process.argv.includes('--admin-restart-for-tun')) {
    managerLogger.info('Detected admin restart for TUN mode, auto-enabling TUN...')

    try {
      if (process.platform === 'win32') {
        const hasAdminPrivileges = await checkAdminPrivileges()
        if (hasAdminPrivileges) {
          await patchControledMihomoConfig({ tun: { enable: true }, dns: { enable: true } })

          const autoRunEnabled = await checkAutoRun()
          if (autoRunEnabled) {
            await enableAutoRun()
          }

          await restartCore()

          managerLogger.info('TUN mode auto-enabled after admin restart')

          mainWindow?.webContents.send('controledMihomoConfigUpdated')
          ipcMain.emit('updateTrayMenu')
        } else {
          managerLogger.warn('Admin restart detected but no admin privileges found')
        }
      }
    } catch (error) {
      managerLogger.error('Failed to auto-enable TUN after admin restart', error)
    }
  } else if (process.platform !== 'linux') {
    await validateTunPermissionsOnStartup(restartCore)
  }
}

export function checkTunPermissions(): Promise<boolean> {
  return checkMihomoCorePermissions()
}

export function manualGrantCorePermition(): Promise<void> {
  return grantTunPermissions()
}
