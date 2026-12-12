import { execFileSync } from 'child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { extname, join } from 'path'
import { app, ipcMain, Menu, nativeImage, shell, systemPreferences, Tray } from 'electron'
import { t } from 'i18next'
import {
  changeCurrentProfile,
  getAppConfig,
  getControledMihomoConfig,
  getProfileConfig,
  patchAppConfig,
  patchControledMihomoConfig
} from '../config'
import { DEFAULT_DELAY_TEST_CONCURRENCY, DEFAULT_MIHOMO_PORTS } from '../../shared/appConfig'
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
import { getRemoteCore, isRemoteCoreEnabled } from '../core/remoteCore'
import {
  quitWithoutCore,
  checkMihomoCorePermissions,
  requestTunPermissions,
  restartAsAdmin
} from '../core/manager'
import { trayLogger } from '../utils/logger'
import { writeClipboardText } from '../utils/clipboard'
import { mapWithConcurrency } from '../utils/concurrency'
import { floatingWindow, triggerFloatingWindow } from './floatingWindow'

export let tray: Tray | null = null
let trayMenu: Menu | null = null
// macOS 流量显示状态，避免异步读取配置导致的时序问题
let macTrafficIconEnabled = false
type TrayIconStatus = 'white' | 'blue' | 'green' | 'red'
type TrayImage = Electron.NativeImage | string
type CustomTrayIconKey = keyof ICustomTrayIcons
const customTrayIconSize = 16
let remoteTrayState: { mode?: OutboundMode; groups: IMihomoMixedGroup[] } = { groups: [] }
let remoteTrayRefresh: Promise<void> | undefined

async function refreshRemoteTrayState(showGroups: boolean): Promise<void> {
  if (!remoteTrayRefresh) {
    remoteTrayRefresh = Promise.all([getControledMihomoConfig(), showGroups ? mihomoGroups() : []])
      .then(([{ mode }, groups]) => {
        remoteTrayState = { mode, groups }
      })
      .catch(() => {
        remoteTrayState = { groups: [] }
      })
      .finally(() => {
        remoteTrayRefresh = undefined
      })
  }
  // An offline NAS must not block this computer's system-proxy switch.
  await Promise.race([remoteTrayRefresh, delay(250)])
}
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

  const remote = isRemoteCoreEnabled()
  const {
    remoteCore,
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
  if (remote) await refreshRemoteTrayState(proxyInTray && process.platform !== 'linux')
  const { mode, tun } = remote
    ? { mode: remoteTrayState.mode, tun: undefined }
    : await getControledMihomoConfig()
  let groupsMenu: Electron.MenuItemConstructorOptions[] = []
  if (proxyInTray && process.platform !== 'linux') {
    try {
      const groups = remote ? remoteTrayState.groups : await mihomoGroups()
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
                  try {
                    await mihomoChangeProxy(group.name, proxy.name)
                    if (autoCloseConnection && !remote) {
                      await mihomoCloseAllConnections(
                        autoCloseConnectionOnlyGroup ? group.name : undefined
                      )
                    }
                    if (remote) mainWindow?.webContents.send('groupsUpdated')
                  } catch (error) {
                    await trayLogger.warn('Failed to select proxy from tray', error)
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
  const { current, items = [] } = remote ? {} : await getProfileConfig()

  const selectMode = async (mode: OutboundMode): Promise<void> => {
    try {
      await patchControledMihomoConfig({ mode })
      if (!remote) await patchMihomoConfig({ mode })
      mainWindow?.webContents.send('controledMihomoConfigUpdated')
      mainWindow?.webContents.send('groupsUpdated')
      ipcMain.emit('updateTrayMenu')
      await updateTrayIcon()
    } catch (error) {
      await trayLogger.warn('Failed to select proxy mode from tray', error)
    }
  }

  const contextMenu = [
    {
      id: 'target',
      visible: !!remoteCore?.url,
      enabled: false,
      label: remote
        ? `${t('remoteCore.remote')} · ${getRemoteCore()?.hostname}`
        : t('remoteCore.local')
    },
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
      click: () => selectMode('rule')
    },
    {
      id: 'global',
      label: t('tray.globalMode'),
      accelerator: globalModeShortcut,
      type: 'radio',
      checked: mode === 'global',
      click: () => selectMode('global')
    },
    {
      id: 'direct',
      label: t('tray.directMode'),
      accelerator: directModeShortcut,
      type: 'radio',
      checked: mode === 'direct',
      click: () => selectMode('direct')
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
      visible: !remote,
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
                    await trayLogger.error('Failed to grant TUN permissions from tray', error)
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
      visible: !remote,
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
                await copyEnv(type)
              }
            }
          })
        }
      : {
          id: 'copyenv',
          label: t('tray.copyEnv'),
          type: 'normal',
          click: async (): Promise<void> => {
            await copyEnv(envType[0])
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
  const { useDockIcon = true, swapTrayClick = false } = await getAppConfig()
  if (process.platform === 'linux') {
    tray = new Tray(pngIcon)
    trayMenu = await buildContextMenu()
    tray.setContextMenu(trayMenu)
  }
  if (process.platform === 'darwin') {
    const icon = nativeImage.createFromPath(templateIcon).resize({ height: 16 })
    icon.setTemplateImage(true)
    tray = new Tray(icon)
  }
  if (process.platform === 'win32') {
    tray = new Tray(icoIcon)
  }
  await updateTrayToolTip()
  tray?.setIgnoreDoubleClickEvents(true)

  await updateTrayIcon()

  if (process.platform === 'darwin') {
    if (!useDockIcon) {
      hideDockIcon()
    }
    // 移除旧监听器防止累积
    ipcMain.removeAllListeners('trayIconUpdate')
    ipcMain.on('trayIconUpdate', async (_, png: string, enabled: boolean, colored = false) => {
      macTrafficIconEnabled = enabled
      const appConfig = await getAppConfig()
      const status = await getTrayIconStatus()
      const customIcon = createCustomTrayImageForStatus(appConfig, status)
      if (customIcon) {
        tray?.setImage(customIcon)
        await updateTrayToolTip(undefined, undefined, true)
        return
      }
      const image = nativeImage.createFromDataURL(png).resize({ height: 16 })
      // 带状态色的图不能当 template image，否则 macOS 只取 alpha 通道，颜色会被丢掉（#1143）
      image.setTemplateImage(!colored)
      tray?.setImage(image)
      await updateTrayToolTip(undefined, undefined, false)
    })
    // macOS 默认行为：左键显示窗口，右键显示菜单
    tray?.addListener('click', async () => {
      if (swapTrayClick) {
        await updateTrayMenu()
      } else {
        triggerMainWindow()
      }
    })
    tray?.addListener('right-click', async () => {
      if (swapTrayClick) {
        triggerMainWindow()
      } else {
        await updateTrayMenu()
      }
    })
  }
  if (process.platform === 'win32') {
    tray?.addListener('click', async () => {
      if (swapTrayClick) {
        await updateTrayMenu()
      } else {
        triggerMainWindow()
      }
    })
    tray?.addListener('right-click', async () => {
      if (swapTrayClick) {
        triggerMainWindow()
      } else {
        await updateTrayMenu()
      }
    })
  }
  if (process.platform === 'linux') {
    tray?.addListener('click', async () => {
      if (swapTrayClick) {
        await updateTrayMenu()
      } else {
        triggerMainWindow()
      }
    })
    // 移除旧监听器防止累积
    ipcMain.removeAllListeners('updateTrayMenu')
    ipcMain.on('updateTrayMenu', async () => {
      await updateTrayMenu()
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
  const { 'mixed-port': mixedPort = DEFAULT_MIHOMO_PORTS.mixed } = await getControledMihomoConfig()
  const { sysProxy } = await getAppConfig()
  const { host } = sysProxy
  const remote = getRemoteCore()
  const proxyUrl = remote
    ? `http://${remote.hostname}:${remote.proxyPort}`
    : `http://${host || '127.0.0.1'}:${mixedPort}`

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

export async function showTrayIcon(): Promise<void> {
  if (!tray) {
    await createTray()
  }
}

export async function closeTrayIcon(): Promise<void> {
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
  if (process.platform === 'linux') {
    return customTrayIcon
  }

  return createMultiScaleTrayImage(icon)
}

function hasCustomTrayIcons(customTrayIcons?: ICustomTrayIcons): boolean {
  return Boolean(customTrayIcons && Object.values(customTrayIcons).some(Boolean))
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

function createCustomTrayImageForStatus(
  appConfig: IAppConfig,
  status: TrayIconStatus
): TrayImage | null {
  return createCustomTrayImage(getCustomTrayIconForStatus(appConfig, status) || '')
}

async function updateTrayToolTip(
  sysProxyEnabled?: boolean,
  tunEnabled?: boolean,
  customIconEnabled?: boolean
): Promise<void> {
  if (!tray) return

  const [{ mode, tun }, appConfig] = await Promise.all([getControledMihomoConfig(), getAppConfig()])
  const sysProxy = sysProxyEnabled ?? appConfig.sysProxy.enable
  const tunStatus = tunEnabled ?? tun?.enable === true
  const isCustomIcon =
    customIconEnabled ??
    Boolean(appConfig.customTrayIcon || hasCustomTrayIcons(appConfig.customTrayIcons))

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

  tray.setToolTip(['Clash Party', ...status].join('\n'))
}

function setTrayImage(iconPath: string): void {
  if (!tray) return

  if (process.platform === 'darwin') {
    const icon = nativeImage.createFromPath(iconPath).resize({ height: 16 })
    tray.setImage(icon)
  } else if (process.platform === 'win32') {
    tray.setImage(iconPath)
  } else if (process.platform === 'linux') {
    tray.setImage(iconPath)
  }
}

export function updateTrayIconImmediate(sysProxyEnabled: boolean, tunEnabled: boolean): void {
  if (!tray) return

  const status = calculateTrayIconStatus(sysProxyEnabled, tunEnabled)
  const iconPaths = getIconPaths()

  getAppConfig().then(async (appConfig) => {
    if (!tray) return
    try {
      const { disableTrayIconColor = false } = appConfig
      const customIcon = createCustomTrayImageForStatus(appConfig, status)
      if (customIcon) {
        tray.setImage(customIcon)
        await updateTrayToolTip(sysProxyEnabled, tunEnabled, true)
        return
      }
      // macOS 流量显示开启时，由 trayIconUpdate 负责图标更新
      if (process.platform === 'darwin' && macTrafficIconEnabled) {
        await updateTrayToolTip(sysProxyEnabled, tunEnabled, false)
        return
      }
      const iconPath = disableTrayIconColor ? iconPaths.white : iconPaths[status]
      setTrayImage(iconPath)
      await updateTrayToolTip(sysProxyEnabled, tunEnabled, false)
    } catch {
      // Failed to update tray icon
    }
  })
}

export async function updateTrayIcon(): Promise<void> {
  if (!tray) return

  const appConfig = await getAppConfig()
  const { disableTrayIconColor = false } = appConfig
  const status = await getTrayIconStatus()
  const iconPaths = getIconPaths()

  try {
    const customIcon = createCustomTrayImageForStatus(appConfig, status)
    if (customIcon) {
      tray.setImage(customIcon)
      await updateTrayToolTip(undefined, undefined, true)
      return
    }
    // macOS 流量显示开启时，由 trayIconUpdate 负责图标更新
    if (process.platform === 'darwin' && macTrafficIconEnabled) {
      await updateTrayToolTip(undefined, undefined, false)
      return
    }
    const iconPath = disableTrayIconColor ? iconPaths.white : iconPaths[status]
    setTrayImage(iconPath)
    await updateTrayToolTip(undefined, undefined, false)
  } catch {
    // Failed to update tray icon
  }
}
