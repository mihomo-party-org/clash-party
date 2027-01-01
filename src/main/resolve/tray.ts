import { execFileSync } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { extname, join } from 'path'
import {
  app,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  shell,
  systemPreferences,
  Tray
} from 'electron'
import { t } from 'i18next'
import {
  changeCurrentProfile,
  getAppConfig,
  getControledMihomoConfig,
  getProfileConfig,
  patchAppConfig,
  patchControledMihomoConfig
} from '../config'
import { DEFAULT_DELAY_TEST_CONCURRENCY } from '../../shared/appConfig'
import icoIcon from '../../../resources/icon.ico?asset'
import icoIconBlue from '../../../resources/icon_blue.ico?asset'
import icoIconRed from '../../../resources/icon_red.ico?asset'
import icoIconGreen from '../../../resources/icon_green.ico?asset'
import pngIcon from '../../../resources/icon.png?asset'
import pngIconBlue from '../../../resources/icon_blue.png?asset'
import pngIconRed from '../../../resources/icon_red.png?asset'
import pngIconGreen from '../../../resources/icon_green.png?asset'
import templateIcon from '../../../resources/iconTemplate.png?asset'
import {
  mihomoChangeProxy,
  mihomoCloseAllConnections,
  mihomoGroups,
  mihomoProxyDelay,
  patchMihomoConfig,
  getTrayIconStatus,
  calculateTrayIconStatus
} from '../core/mihomoApi'
import { mainWindow, showMainWindow, triggerMainWindow } from '../window'
import { dataDir, logDir, mihomoCoreDir, mihomoWorkDir } from '../utils/dirs'
import { triggerSysProxy } from '../sys/sysproxy'
import {
  quitWithoutCore,
  checkMihomoCorePermissions,
  isElevationCancelledError,
  requestTunPermissions,
  restartAsAdmin
} from '../core/manager'
import { trayLogger } from '../utils/logger'
import { localProxyPorts } from '../utils/localProxyPorts'
import { writeClipboardText } from '../utils/clipboard'
import { mapWithConcurrency } from '../utils/concurrency'
import { floatingWindow, triggerFloatingWindow } from './floatingWindow'

export let tray: Tray | null = null
let trayMenu: Menu | null = null
let lastAppliedTrayImageKey: string | null = null
// macOS 流量显示状态，避免异步读取配置导致的时序问题
let macTrafficIconEnabled = false
type TrayIconStatus = 'white' | 'blue' | 'green' | 'red'
type TrayImage = Electron.NativeImage | string
type CustomTrayIconKey = keyof ICustomTrayIcons
interface ResolvedTrayImage {
  image: TrayImage
  key: string | null
  isCustom: boolean
}
const customTrayIconSize = 16
const customTrayIconScaleFactors = [1, 1.25, 1.5, 2, 2.5, 3]

// 内核的 /group/:name/delay 会把组内节点一次性全部发出去，无视"延迟测试并发数"设置，
// 校园网等限制并发连接的网络下会全部超时（#1507）。和代理组页面一样按并发数逐个节点测。
async function testGroupDelay(group: IMihomoMixedGroup): Promise<void> {
  const { delayTestConcurrency } = await getAppConfig()
  const concurrency =
    delayTestConcurrency && delayTestConcurrency > 0
      ? delayTestConcurrency
      : DEFAULT_DELAY_TEST_CONCURRENCY
  await mapWithConcurrency(group.all, concurrency, async (proxy) => {
    try {
      await mihomoProxyDelay(
        proxy.name,
        group.testUrl,
        'provider-name' in proxy ? proxy['provider-name'] : undefined
      )
    } catch {
      // 超时等失败由内核记进节点的延迟历史，不影响其余节点
    }
  })
}

export const buildContextMenu = async (): Promise<Menu> => {
  // 添加调试日志
  await trayLogger.debug('Current translation for tray.showWindow', t('tray.showWindow'))
  await trayLogger.debug(
    'Current translation for tray.hideFloatingWindow',
    t('tray.hideFloatingWindow')
  )
  await trayLogger.debug(
    'Current translation for tray.showFloatingWindow',
    t('tray.showFloatingWindow')
  )

  const { mode, tun } = await getControledMihomoConfig()
  const {
    sysProxy,
    envType = process.platform === 'win32' ? ['powershell'] : ['bash'],
    autoCloseConnection,
    autoCloseConnectionOnlyGroup = false,
    proxyInTray = true,
    showCurrentProxyInTray = false,
    trayProxyGroupStyle = 'default',
    triggerSysProxyShortcut = '',
    showFloatingWindowShortcut = '',
    showWindowShortcut = '',
    triggerTunShortcut = '',
    ruleModeShortcut = '',
    globalModeShortcut = '',
    directModeShortcut = '',
    quitWithoutCoreShortcut = '',
    restartAppShortcut = ''
  } = await getAppConfig()
  let groupsMenu: Electron.MenuItemConstructorOptions[] = []
  if (proxyInTray && process.platform !== 'linux') {
    try {
      const groups = await mihomoGroups()
      const groupItems: Electron.MenuItemConstructorOptions[] = groups.map((group) => {
        const groupLabel = showCurrentProxyInTray ? `${group.name} | ${group.now}` : group.name

        return {
          id: group.name,
          label: groupLabel,
          type: 'submenu' as const,
          submenu: [
            {
              id: `${group.name}-delay-test`,
              label: t('tray.delayTest'),
              type: 'normal' as const,
              click: async (): Promise<void> => {
                try {
                  await testGroupDelay(group)
                  mainWindow?.webContents.send('groupsUpdated')
                } catch (error) {
                  await trayLogger.error(`Failed to test proxy group delay: ${group.name}`, error)
                }
              }
            },
            { type: 'separator' as const },
            ...group.all.map((proxy) => {
              const delay = proxy.history.length
                ? proxy.history[proxy.history.length - 1].delay
                : -1
              let displayDelay = `(${delay}ms)`
              if (delay === -1) {
                displayDelay = ''
              }
              if (delay === 0) {
                displayDelay = '(Timeout)'
              }
              return {
                id: proxy.name,
                label: `${proxy.name}   ${displayDelay}`,
                type: 'radio' as const,
                checked: proxy.name === group.now,
                click: async (): Promise<void> => {
                  await mihomoChangeProxy(group.name, proxy.name)
                  if (autoCloseConnection) {
                    await mihomoCloseAllConnections(
                      autoCloseConnectionOnlyGroup ? group.name : undefined
                    )
                  }
                }
              }
            })
          ]
        }
      })

      if (trayProxyGroupStyle === 'submenu') {
        groupsMenu = [
          { type: 'separator' },
          {
            id: 'proxy-groups',
            label: t('tray.proxyGroups'),
            type: 'submenu',
            submenu: groupItems
          }
        ]
      } else {
        groupsMenu = groupItems
        groupsMenu.unshift({ type: 'separator' })
      }
    } catch {
      // ignore
      // 避免出错时无法创建托盘菜单
    }
  }
  const { current, items = [] } = await getProfileConfig()

  const contextMenu = [
    {
      id: 'show',
      accelerator: showWindowShortcut,
      label: t('tray.showWindow'),
      type: 'normal',
      click: (): void => {
        showMainWindow()
      }
    },
    {
      id: 'show-floating',
      accelerator: showFloatingWindowShortcut,
      label: floatingWindow?.isVisible()
        ? t('tray.hideFloatingWindow')
        : t('tray.showFloatingWindow'),
      type: 'normal',
      click: async (): Promise<void> => {
        await triggerFloatingWindow()
      }
    },
    {
      id: 'rule',
      label: t('tray.ruleMode'),
      accelerator: ruleModeShortcut,
      type: 'radio',
      checked: mode === 'rule',
      click: async (): Promise<void> => {
        await patchControledMihomoConfig({ mode: 'rule' })
        await patchMihomoConfig({ mode: 'rule' })
        mainWindow?.webContents.send('controledMihomoConfigUpdated')
        mainWindow?.webContents.send('groupsUpdated')
        ipcMain.emit('updateTrayMenu')
        await updateTrayIcon()
      }
    },
    {
      id: 'global',
      label: t('tray.globalMode'),
      accelerator: globalModeShortcut,
      type: 'radio',
      checked: mode === 'global',
      click: async (): Promise<void> => {
        await patchControledMihomoConfig({ mode: 'global' })
        await patchMihomoConfig({ mode: 'global' })
        mainWindow?.webContents.send('controledMihomoConfigUpdated')
        mainWindow?.webContents.send('groupsUpdated')
        ipcMain.emit('updateTrayMenu')
        await updateTrayIcon()
      }
    },
    {
      id: 'direct',
      label: t('tray.directMode'),
      accelerator: directModeShortcut,
      type: 'radio',
      checked: mode === 'direct',
      click: async (): Promise<void> => {
        await patchControledMihomoConfig({ mode: 'direct' })
        await patchMihomoConfig({ mode: 'direct' })
        mainWindow?.webContents.send('controledMihomoConfigUpdated')
        mainWindow?.webContents.send('groupsUpdated')
        ipcMain.emit('updateTrayMenu')
        await updateTrayIcon()
      }
    },
    { type: 'separator' },
    {
      type: 'checkbox',
      label: t('tray.systemProxy'),
      accelerator: triggerSysProxyShortcut,
      checked: sysProxy.enable,
      click: async (item): Promise<void> => {
        const enable = item.checked
        try {
          await triggerSysProxy(enable)
          await patchAppConfig({ sysProxy: { enable } })
          mainWindow?.webContents.send('appConfigUpdated')
          floatingWindow?.webContents.send('appConfigUpdated')
        } catch {
          // ignore
        } finally {
          ipcMain.emit('updateTrayMenu')
          await updateTrayIcon()
        }
      }
    },
    {
      type: 'checkbox',
      label: t('tray.tun'),
      accelerator: triggerTunShortcut,
      checked: tun?.enable ?? false,
      click: async (item): Promise<void> => {
        const enable = item.checked
        try {
          if (enable) {
            // 检查权限
            try {
              const hasPermissions = await checkMihomoCorePermissions()

              if (!hasPermissions) {
                if (process.platform === 'win32') {
                  try {
                    await restartAsAdmin()
                    return
                  } catch (error) {
                    await trayLogger.error('Failed to restart as admin from tray', error)
                    item.checked = false
                    ipcMain.emit('updateTrayMenu')
                    return
                  }
                } else {
                  try {
                    await requestTunPermissions()
                  } catch (error) {
                    if (!isElevationCancelledError(error)) {
                      await trayLogger.error('Failed to grant TUN permissions from tray', error)
                    }
                    item.checked = false
                    ipcMain.emit('updateTrayMenu')
                    return
                  }
                }
              }
            } catch (error) {
              await trayLogger.warn('Permission check failed in tray', error)
              item.checked = false
              ipcMain.emit('updateTrayMenu')
              return
            }

            await patchControledMihomoConfig({ tun: { enable }, dns: { enable: true } })
          } else {
            await patchControledMihomoConfig({ tun: { enable } })
          }
          mainWindow?.webContents.send('controledMihomoConfigUpdated')
          floatingWindow?.webContents.send('controledMihomoConfigUpdated')
        } catch {
          // ignore
        } finally {
          ipcMain.emit('updateTrayMenu')
          await updateTrayIcon()
        }
      }
    },
    ...groupsMenu,
    { type: 'separator' },
    {
      type: 'submenu',
      label: t('tray.profiles'),
      submenu: items.map((item) => {
        return {
          type: 'radio',
          label: item.name,
          checked: item.id === current,
          click: async (): Promise<void> => {
            if (item.id === current) return
            await changeCurrentProfile(item.id)
            mainWindow?.webContents.send('profileConfigUpdated')
            ipcMain.emit('updateTrayMenu')
            await updateTrayIcon()
          }
        }
      })
    },
    { type: 'separator' },
    {
      type: 'submenu',
      label: t('tray.openDirectories.title'),
      submenu: [
        {
          type: 'normal',
          label: t('tray.openDirectories.appDir'),
          click: (): Promise<string> => shell.openPath(dataDir())
        },
        {
          type: 'normal',
          label: t('tray.openDirectories.workDir'),
          click: (): Promise<string> => shell.openPath(mihomoWorkDir())
        },
        {
          type: 'normal',
          label: t('tray.openDirectories.coreDir'),
          click: (): Promise<string> => shell.openPath(mihomoCoreDir())
        },
        {
          type: 'normal',
          label: t('tray.openDirectories.logDir'),
          click: (): Promise<string> => shell.openPath(logDir())
        }
      ]
    },
    envType.length > 1
      ? {
          type: 'submenu',
          label: t('tray.copyEnv'),
          submenu: envType.map((type) => {
            return {
              id: type,
              label: type,
              type: 'normal',
              click: async (): Promise<void> => {
                await copyEnvOrNotify(type)
              }
            }
          })
        }
      : {
          id: 'copyenv',
          label: t('tray.copyEnv'),
          type: 'normal',
          click: async (): Promise<void> => {
            await copyEnvOrNotify(envType[0])
          }
        },
    { type: 'separator' },
    {
      id: 'quitWithoutCore',
      label: t('actions.lightMode.button'),
      type: 'normal',
      accelerator: quitWithoutCoreShortcut,
      click: quitWithoutCore
    },
    {
      id: 'restart',
      label: t('actions.restartApp'),
      type: 'normal',
      accelerator: restartAppShortcut,
      click: (): void => {
        app.relaunch()
        app.quit()
      }
    },
    {
      id: 'quit',
      label: t('actions.quit.button'),
      type: 'normal',
      accelerator: 'CommandOrControl+Q',
      click: (): void => app.quit()
    }
  ] as Electron.MenuItemConstructorOptions[]
  return Menu.buildFromTemplate(contextMenu)
}

export async function createTray(): Promise<void> {
  if (tray) return
  const [appConfig, controledConfig] = await Promise.all([
    getAppConfig(),
    getControledMihomoConfig()
  ])
  if (tray) return

  const { useDockIcon = true, swapTrayClick = false } = appConfig
  const sysProxyEnabled = appConfig.sysProxy.enable
  const tunEnabled = controledConfig.tun?.enable === true
  const status = calculateTrayIconStatus(sysProxyEnabled, tunEnabled)
  const resolved = resolveTrayImage(appConfig, status)

  let initialImage: TrayImage
  if (resolved) {
    initialImage = resolved.image
    lastAppliedTrayImageKey = resolved.key
  } else {
    const icon = nativeImage.createFromPath(templateIcon).resize({ height: 16 })
    icon.setTemplateImage(true)
    initialImage = icon
    lastAppliedTrayImageKey = null
  }

  tray = new Tray(initialImage)
  tray.setToolTip(
    formatTrayToolTip(
      controledConfig.mode,
      sysProxyEnabled,
      tunEnabled,
      resolved?.isCustom ?? false
    )
  )
  tray.setIgnoreDoubleClickEvents(true)

  // macOS 上 Control+点击是次级点击，Electron 会以带 ctrlKey 的 click 事件上报。
  // 系统右键事件到不了应用时（macOS 27 beta，#1907），菜单仍可通过 Control+点击打开。
  tray.addListener('click', async (event: Electron.KeyboardEvent) => {
    const secondary = process.platform === 'darwin' && event.ctrlKey === true
    if (secondary ? !swapTrayClick : swapTrayClick) {
      await updateTrayMenu()
    } else {
      triggerMainWindow()
    }
  })
  if (process.platform === 'linux') {
    ipcMain.removeAllListeners('updateTrayMenu')
    ipcMain.on('updateTrayMenu', async () => {
      trayMenu = await buildContextMenu()
      tray?.setContextMenu(trayMenu)
    })
    trayMenu = await buildContextMenu()
    tray?.setContextMenu(trayMenu)
  } else {
    tray.addListener('right-click', async () => {
      if (swapTrayClick) {
        triggerMainWindow()
      } else {
        await updateTrayMenu()
      }
    })
  }

  if (process.platform === 'darwin') {
    if (!useDockIcon) {
      hideDockIcon()
    }
    ipcMain.removeAllListeners('trayIconUpdate')
    ipcMain.on('trayIconUpdate', async (_, png: string, enabled: boolean, colored = false) => {
      macTrafficIconEnabled = enabled
      if (!enabled) {
        await updateTrayIcon()
        return
      }
      const [currentAppConfig, currentControled] = await Promise.all([
        getAppConfig(),
        getControledMihomoConfig()
      ])
      if (!macTrafficIconEnabled || !tray) return
      const currentSysProxy = currentAppConfig.sysProxy.enable
      const currentTun = currentControled.tun?.enable === true
      const currentStatus = calculateTrayIconStatus(currentSysProxy, currentTun)
      const currentResolved = resolveTrayImage(currentAppConfig, currentStatus)
      if (currentResolved?.isCustom) {
        applyTrayImage(currentResolved)
      } else {
        const image = nativeImage.createFromDataURL(png).resize({ height: 16 })
        // 带状态色的图不能当 template image，否则 macOS 只取 alpha 通道，颜色会被丢掉（#1143）
        image.setTemplateImage(!colored)
        lastAppliedTrayImageKey = null
        tray.setImage(image)
      }
      tray.setToolTip(
        formatTrayToolTip(
          currentControled.mode,
          currentSysProxy,
          currentTun,
          currentResolved?.isCustom ?? false
        )
      )
    })
  }
}

async function updateTrayMenu(): Promise<void> {
  trayMenu = await buildContextMenu()
  tray?.popUpContextMenu(trayMenu) // 弹出菜单
  if (process.platform === 'linux') {
    tray?.setContextMenu(trayMenu)
  }
}

export async function copyEnv(
  type: 'bash' | 'cmd' | 'powershell' | 'fish' | 'nushell'
): Promise<void> {
  const { http, socks } = localProxyPorts(await getControledMihomoConfig())
  if (!http && !socks) throw new Error(t('sysproxy.error.noProxyPort'))
  const { sysProxy } = await getAppConfig()
  const proxyHost = sysProxy.host || '127.0.0.1'
  // without the mixed port use the HTTP port, or the SOCKS port if that is the only one (#1572)
  const proxyUrl =
    !http && socks ? `socks5://${proxyHost}:${socks}` : `http://${proxyHost}:${http ?? 0}`

  let text: string
  switch (type) {
    case 'bash': {
      text = `export https_proxy=${proxyUrl} http_proxy=${proxyUrl} all_proxy=${proxyUrl}`
      break
    }
    case 'cmd': {
      text = `set http_proxy=${proxyUrl}\r\nset https_proxy=${proxyUrl}`
      break
    }
    case 'powershell': {
      text = `$env:HTTP_PROXY="${proxyUrl}"; $env:HTTPS_PROXY="${proxyUrl}"`
      break
    }
    case 'fish': {
      text = `set -x http_proxy ${proxyUrl}; set -x https_proxy ${proxyUrl}; set -x all_proxy ${proxyUrl}`
      break
    }
    case 'nushell': {
      text = `$env.HTTP_PROXY = "${proxyUrl}"; $env.HTTPS_PROXY = "${proxyUrl}"; $env.ALL_PROXY = "${proxyUrl}"`
      break
    }
  }

  await writeClipboardText(text)
}

async function copyEnvOrNotify(
  type: 'bash' | 'cmd' | 'powershell' | 'fish' | 'nushell'
): Promise<void> {
  try {
    await copyEnv(type)
  } catch (error) {
    new Notification({ title: error instanceof Error ? error.message : String(error) }).show()
  }
}

export async function showTrayIcon(): Promise<void> {
  if (!tray) {
    await createTray()
  }
}

export async function closeTrayIcon(): Promise<void> {
  lastAppliedTrayImageKey = null
  if (tray) {
    tray.destroy()
  }
  tray = null
  trayMenu = null
}

// macOS 的 Dock 图标显隐都是异步生效的，而且 Electron 的 Browser::DockHide 会在上一次 DockShow
// 之后 1 秒内直接 return（规避 TransformProcessType 留下多个 Dock 图标的系统 bug）。
// 快速点击托盘时 show/hide 交替出现，hide 被静默丢弃，Dock 图标就留在原地不再隐藏（#1867）。
// 这里把显隐串行化，并在 Electron 的抑制窗口内推迟 hide，同时用期望状态做合并，避免过期操作生效。
const DOCK_HIDE_SUPPRESSION = 1100
let dockIconChain: Promise<void> = Promise.resolve()
let desiredDockVisible: boolean | null = null
let lastDockShowAt = 0

function setDockIconVisible(visible: boolean): Promise<void> {
  const dock = app.dock
  if (process.platform !== 'darwin' || !dock) return Promise.resolve()

  desiredDockVisible = visible
  dockIconChain = dockIconChain
    .then(async () => {
      // 排队期间期望状态被改写，说明这次操作已经过期
      if (desiredDockVisible !== visible) return
      if (visible) {
        if (dock.isVisible()) return
        lastDockShowAt = Date.now()
        await dock.show()
        return
      }
      const suppressed = DOCK_HIDE_SUPPRESSION - (Date.now() - lastDockShowAt)
      if (suppressed > 0) {
        await new Promise((resolve) => setTimeout(resolve, suppressed))
        if (desiredDockVisible !== visible) return
      }
      // 不能用 isVisible() 提前返回：hide 被抑制时激活策略仍是 regular，必须真的再调一次
      dock.hide()
    })
    .catch(() => {})

  return dockIconChain
}

export async function showDockIcon(): Promise<void> {
  await setDockIconVisible(true)
}

export async function hideDockIcon(): Promise<void> {
  await setDockIconVisible(false)
}

const getIconPaths = (): Record<TrayIconStatus, string> => {
  if (process.platform === 'win32') {
    return {
      white: icoIcon,
      blue: icoIconBlue,
      green: icoIconGreen,
      red: icoIconRed
    }
  } else {
    return {
      white: pngIcon,
      blue: pngIconBlue,
      green: pngIconGreen,
      red: pngIconRed
    }
  }
}

// macOS 打开“在状态栏显示网速”后，托盘图标改由渲染进程把图标和文字合成一张图，主进程只负责显示。
// 合成图此前一律按 template image 处理，macOS 只取 alpha 通道，系统代理/虚拟网卡的状态色全部丢失，
// 也就是“显示网速时图标颜色无效”（#1143）。这里把该用哪张图、文字用什么颜色告诉渲染进程，
// 由它连状态色一起画进去；不带状态色时保持原样，继续走 template image。
export async function getTrayTrafficStyle(): Promise<ITrayTrafficStyle> {
  const { disableTrayIconColor = false, trayTrafficTextColor = 'auto' } = await getAppConfig()
  const status = await getTrayIconStatus()
  const colored = !disableTrayIconColor && status !== 'white'
  const source = nativeImage.createFromPath(colored ? getIconPaths()[status] : templateIcon)
  // 只缩不放：状态图标是 512px，直接丢给渲染进程既浪费又要一次性缩到 36px；模板图标本身只有 64px
  const icon =
    source.getSize().height > customTrayIconSize * 8
      ? source.resize({ height: customTrayIconSize * 8, quality: 'best' })
      : source
  // template image 由系统按菜单栏外观自动反色，自己上色时只能跟随系统外观。
  // 这里读系统级设置而不是 nativeTheme：后者会被应用内的浅色/深色主题覆盖，而菜单栏跟的是系统。
  const systemDark =
    process.platform === 'darwin' &&
    systemPreferences.getUserDefault('AppleInterfaceStyle', 'string') === 'Dark'

  const textColor =
    trayTrafficTextColor === 'white'
      ? '#ffffff'
      : trayTrafficTextColor === 'black'
        ? '#000000'
        : colored && systemDark
          ? '#ffffff'
          : '#000000'

  return {
    icon: icon.isEmpty() ? '' : icon.toDataURL(),
    colored,
    textColor
  }
}

function resizeTrayImageForScale(
  icon: Electron.NativeImage,
  scaleFactor: number
): Electron.NativeImage {
  const targetHeight = Math.round(customTrayIconSize * scaleFactor)

  return icon.resize({ height: targetHeight, quality: 'best' })
}

function createMultiScaleTrayImage(icon: Electron.NativeImage): Electron.NativeImage {
  const trayImage = nativeImage.createEmpty()

  for (const scaleFactor of customTrayIconScaleFactors) {
    const resizedIcon = resizeTrayImageForScale(icon, scaleFactor)
    if (resizedIcon.isEmpty()) continue

    trayImage.addRepresentation({
      scaleFactor,
      buffer: resizedIcon.toPNG()
    })
  }

  if (!trayImage.isEmpty()) {
    if (process.platform === 'darwin') {
      trayImage.setTemplateImage(true)
    }
    return trayImage
  }

  const fallback = resizeTrayImageForScale(icon, 1)
  if (process.platform === 'darwin') {
    fallback.setTemplateImage(true)
  }
  return fallback
}

function createMacIconImage(iconPath: string): Electron.NativeImage | null {
  if (process.platform !== 'darwin') return null
  if (!['.ico', '.icns'].includes(extname(iconPath).toLowerCase())) return null

  let tempDir = ''
  try {
    tempDir = mkdtempSync(join(tmpdir(), 'clash-party-tray-icon-'))
    const pngPath = join(tempDir, 'icon.png')
    execFileSync('sips', ['-s', 'format', 'png', iconPath, '--out', pngPath], {
      stdio: 'ignore',
      timeout: 5000
    })
    const icon = nativeImage.createFromBuffer(readFileSync(pngPath))
    return icon.isEmpty() ? null : icon
  } catch {
    return null
  } finally {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true })
    }
  }
}

function createCustomTrayImage(customTrayIcon: string): TrayImage | null {
  if (!customTrayIcon) return null

  if (customTrayIcon.startsWith('data:image/')) {
    const icon = nativeImage.createFromDataURL(customTrayIcon)
    if (icon.isEmpty()) return null

    return createMultiScaleTrayImage(icon)
  }

  if (!existsSync(customTrayIcon)) return null

  const iconExt = extname(customTrayIcon).toLowerCase()
  let icon = nativeImage.createFromPath(customTrayIcon)
  if (icon.isEmpty()) {
    icon = createMacIconImage(customTrayIcon) || nativeImage.createEmpty()
  }
  if (icon.isEmpty()) return null

  if (process.platform === 'win32' && iconExt === '.ico') {
    return customTrayIcon
  }

  return createMultiScaleTrayImage(icon)
}

function getCustomTrayIconKey(status: TrayIconStatus): CustomTrayIconKey {
  switch (status) {
    case 'blue':
      return 'sysProxy'
    case 'green':
      return 'tun'
    case 'red':
      return 'tun'
    case 'white':
    default:
      return 'off'
  }
}

function getCustomTrayIconForStatus(
  appConfig: IAppConfig,
  status: TrayIconStatus
): string | undefined {
  const { customTrayIcon = '', customTrayIcons = {} } = appConfig
  const iconKey = getCustomTrayIconKey(status)

  if (customTrayIcons[iconKey]) return customTrayIcons[iconKey]

  if (status === 'red') {
    return customTrayIcons.sysProxy || customTrayIcon
  }

  return customTrayIcon
}

function formatTrayToolTip(
  mode: OutboundMode | undefined,
  sysProxy: boolean,
  tunStatus: boolean,
  isCustomIcon: boolean
): string {
  const modeLabel =
    mode === 'global'
      ? t('tray.globalMode')
      : mode === 'direct'
        ? t('tray.directMode')
        : t('tray.ruleMode')
  const status = [
    `${t('tray.tooltip.mode')}: ${modeLabel}`,
    `${t('tray.systemProxy')}: ${sysProxy ? t('tray.tooltip.enabled') : t('tray.tooltip.disabled')}`,
    `${t('tray.tun')}: ${tunStatus ? t('tray.tooltip.enabled') : t('tray.tooltip.disabled')}`
  ]

  if (isCustomIcon) {
    status.push(t('tray.tooltip.customIcon'))
  }

  return ['Clash Party', ...status].join('\n')
}

function createStandardTrayImage(iconPath: string): TrayImage {
  if (process.platform === 'win32') return iconPath
  const height = process.platform === 'darwin' ? 16 : 64
  return nativeImage.createFromPath(iconPath).resize({ height, quality: 'best' })
}

function resolveTrayImage(appConfig: IAppConfig, status: TrayIconStatus): ResolvedTrayImage | null {
  const customSource = getCustomTrayIconForStatus(appConfig, status) || ''
  const customIcon = createCustomTrayImage(customSource)
  if (customIcon) {
    return {
      image: customIcon,
      key: customSource.startsWith('data:image/') ? `custom:${customSource}` : null,
      isCustom: true
    }
  }
  // macOS 流量显示开启时，由 trayIconUpdate 负责图标更新
  if (process.platform === 'darwin' && macTrafficIconEnabled) {
    return null
  }
  const { disableTrayIconColor = false } = appConfig
  const iconPaths = getIconPaths()
  const iconPath = disableTrayIconColor ? iconPaths.white : iconPaths[status]
  return {
    image: createStandardTrayImage(iconPath),
    key: `standard:${iconPath}`,
    isCustom: false
  }
}

function applyTrayImage(resolved: ResolvedTrayImage): void {
  if (!tray) return
  if (resolved.key !== null && resolved.key === lastAppliedTrayImageKey) return
  lastAppliedTrayImageKey = resolved.key
  tray.setImage(resolved.image)
}

function applyTraySnapshot(
  appConfig: IAppConfig,
  mode: OutboundMode | undefined,
  sysProxyEnabled: boolean,
  tunEnabled: boolean
): void {
  if (!tray) return
  const status = calculateTrayIconStatus(sysProxyEnabled, tunEnabled)
  const resolved = resolveTrayImage(appConfig, status)
  if (resolved) {
    applyTrayImage(resolved)
  }
  tray.setToolTip(formatTrayToolTip(mode, sysProxyEnabled, tunEnabled, resolved?.isCustom ?? false))
}

export function updateTrayIconImmediate(sysProxyEnabled: boolean, tunEnabled: boolean): void {
  if (!tray) return

  void Promise.all([getAppConfig(), getControledMihomoConfig()])
    .then(([appConfig, { mode }]) => {
      applyTraySnapshot(appConfig, mode, sysProxyEnabled, tunEnabled)
    })
    .catch(() => {})
}

export async function updateTrayIcon(): Promise<void> {
  if (!tray) return

  try {
    const [appConfig, { mode, tun }] = await Promise.all([
      getAppConfig(),
      getControledMihomoConfig()
    ])
    applyTraySnapshot(appConfig, mode, appConfig.sysProxy.enable, tun?.enable === true)
  } catch {
    // Failed to update tray icon
  }
}
