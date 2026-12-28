import { spawn, exec, execFileSync } from 'child_process'
import { promisify } from 'util'
import { stat } from 'fs/promises'
import { existsSync, readFileSync } from 'fs'
import { app, BaseWindow, powerMonitor } from 'electron'
import { stopCoreForExit, cleanupCoreWatcher } from './core/manager'
import { primeAdminPrivilegesCache } from './core/admin'
import { triggerSysProxy, disableSysProxySync } from './sys/sysproxy'
import { stopSSIDCheck } from './sys/ssid'
import { closeTrafficUsage } from './traffic/recorder'
import { stopMonitor } from './resolve/trafficMonitor'
import { appConfigPath, exePath } from './utils/dirs'
import { parse } from './utils/yaml'
import { saveMainWindowState } from './window'

export function customRelaunch(): void {
  const script = `while kill -0 ${process.pid} 2>/dev/null; do
  sleep 0.1
done
${process.argv.join(' ')} & disown
exit
`
  spawn('sh', ['-c', script], {
    detached: true,
    stdio: 'ignore'
  })
}

export async function fixUserDataPermissions(): Promise<void> {
  if (process.platform !== 'darwin') return

  const userDataPath = app.getPath('userData')
  if (!existsSync(userDataPath)) return

  try {
    const stats = await stat(userDataPath)
    const currentUid = process.getuid?.() || 0

    if (stats.uid === 0 && currentUid !== 0) {
      const execPromise = promisify(exec)
      const username = process.env.USER || process.env.LOGNAME
      if (username) {
        await execPromise(`chown -R "${username}:staff" "${userDataPath}"`)
        await execPromise(`chmod -R u+rwX "${userDataPath}"`)
      }
    }
  } catch {
    // ignore
  }
}

export function setupPlatformSpecifics(): void {
  if (process.platform === 'linux') {
    app.relaunch = customRelaunch
  }

  // https://github.com/electron/electron/issues/43278
  // https://github.com/electron/electron/issues/36698
  const electronMajor = parseInt(process.versions.electron.split('.')[0], 10) || 0
  if (process.platform === 'win32' && !exePath().startsWith('C') && electronMajor < 38) {
    app.commandLine.appendSwitch('in-process-gpu')
  }

  if (process.platform === 'win32') {
    const elevated = isWindowsElevatedSync()
    if (elevated === true) {
      primeAdminPrivilegesCache(true)
      app.commandLine.appendSwitch('disable-gpu-sandbox')
    }
  }
}

// app.disableHardwareAcceleration() 只在 ready 之前有效。配置的异步初始化（initBasic、getAppConfig）
// 有几十次文件操作，等它们结束时 ready 通常已经触发，调用只会抛错，开关不生效。
// 所以在启动的同步阶段直接读一次配置文件。
export function applyHardwareAccelerationConfig(): void {
  let content: string
  try {
    content = readFileSync(appConfigPath(), 'utf-8')
  } catch (e) {
    // 首次启动还没有配置文件，保持默认（不关闭）
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
    throw e
  }
  const config = parse<Partial<IAppConfig>>(content)
  if (config.disableHardwareAcceleration === true) {
    app.disableHardwareAcceleration()
  }
}

function isWindowsElevatedSync(): boolean | null {
  if (process.platform !== 'win32') return false
  try {
    execFileSync('fltmc', [], { stdio: 'ignore', windowsHide: true, timeout: 800 })
    return true
  } catch {
    // 只有成功结果可安全缓存；所有失败交给异步 fltmc + net session 回退确认。
    return null
  }
}

let sessionEndWindow: BaseWindow | null = null

export function setupAppLifecycle(): void {
  let sysProxyDisabled = false
  let cleanupPromise: Promise<void> | null = null

  const withTimeout = async (promise: Promise<void>, timeout: number): Promise<void> => {
    let timeoutId: NodeJS.Timeout | null = null

    try {
      await Promise.race([
        promise,
        new Promise<void>((resolve) => {
          timeoutId = setTimeout(resolve, timeout)
        })
      ])
    } finally {
      if (timeoutId) clearTimeout(timeoutId)
    }
  }

  const cleanupBeforeExit = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise

    cleanupPromise = (async () => {
      saveMainWindowState() // 硬退出补一次落盘

      cleanupCoreWatcher()
      stopSSIDCheck()

      if (process.platform !== 'darwin') {
        disableSysProxySync()
        sysProxyDisabled = true
      }

      const cleanupTasks: Promise<unknown>[] = [
        stopCoreForExit(),
        closeTrafficUsage(),
        stopMonitor()
      ]
      if (process.platform === 'darwin') {
        cleanupTasks.push(
          triggerSysProxy(false, { helperTimeout: 750, force: true }).then(() => {
            sysProxyDisabled = true
          })
        )
      }

      // Give core teardown enough headroom to actually kill the child. On
      // macOS releasing utun inside the kernel routinely takes 1-2s, and
      // stopCoreForExit now waits for the core to exit (SIGINT then SIGKILL
      // after coreShutdownTimeout=3s) before returning. A 1.2s window here
      // would race that path and leave orphan mihomo processes behind, which
      // is the root cause of the "multiple cores" symptom on macOS.
      await withTimeout(
        Promise.allSettled(cleanupTasks).then(() => {}),
        5000
      )
    })()

    return cleanupPromise
  }

  app.on('window-all-closed', () => {
    // Keep the app and tray alive when lightweight tray mode destroys the renderer window.
  })

  // Windows 注销/关机可能先触发窗口 session-end；复用同一清理 Promise，
  // 避免与 powerMonitor.shutdown 重复执行普通、无界的核心和代理清理。
  const onSessionEnd = async (): Promise<void> => {
    await cleanupBeforeExit()
    app.exit()
  }

  app.on('browser-window-created', (_event, window) => {
    window.on('session-end', onSessionEnd)
  })

  // session-end 只发给窗口，powerMonitor 的 shutdown 在 Windows 上也不会触发。轻量模式销毁主窗口、
  // 又没开悬浮窗时进程里没有任何窗口，关机后系统代理会一直开着，所以常驻一个隐藏窗口来接收它。
  // Win7 版使用的 Electron 22 没有 BaseWindow，保持原有行为。
  if (process.platform === 'win32' && typeof BaseWindow === 'function') {
    app
      .whenReady()
      .then(() => {
        sessionEndWindow = new BaseWindow({
          show: false,
          width: 1,
          height: 1,
          frame: false,
          skipTaskbar: true,
          focusable: false
        })
        sessionEndWindow.on('session-end', onSessionEnd)
      })
      .catch(() => {
        // 创建失败只是少了这层兜底，有窗口时仍由窗口的 session-end 处理
      })
  }

  app.on('before-quit', async (e) => {
    e.preventDefault()
    await cleanupBeforeExit()
    app.exit()
  })

  // Electron types omit the shutdown event argument documented by powerMonitor.
  powerMonitor.on('shutdown', async (event?: Electron.Event) => {
    // Request the delay before yielding so macOS can keep network services
    // available while the helper clears the system proxy.
    if (process.platform === 'darwin') event?.preventDefault()
    try {
      await cleanupBeforeExit()
    } finally {
      app.exit()
    }
  })

  // 唤醒后的恢复统一由 sys/resume.ts 的 initResumeRecovery() 处理：等网络回来后
  // 按实际故障分别处置（内核失联则重启、TUN 网卡消失则重建、其余情况热重载配置），
  // 并重新下发系统代理。此处不再单独注册监听器，否则多个 resume 处理器会互相叠加。

  app.on('will-quit', () => {
    if (!sysProxyDisabled) {
      disableSysProxySync()
    }
  })
}

export function getSystemLanguage(): 'zh-CN' | 'en-US' {
  const locale = app.getLocale()
  return locale.startsWith('zh') ? 'zh-CN' : 'en-US'
}
