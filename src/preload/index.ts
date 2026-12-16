import { contextBridge, ipcRenderer, webUtils } from 'electron'

// 允许的 invoke channels 白名单
const validInvokeChannels = [
  // Mihomo API
  'mihomoVersion',
  'mihomoCloseConnection',
  'mihomoCloseAllConnections',
  'mihomoRules',
  'mihomoRulesDisable',
  'mihomoProxies',
  'mihomoGroups',
  'mihomoProxyProviders',
  'mihomoUpdateProxyProviders',
  'mihomoRuleProviders',
  'mihomoUpdateRuleProviders',
  'mihomoChangeProxy',
  'mihomoUnfixedProxy',
  'mihomoUpgradeGeo',
  'mihomoUpgrade',
  'mihomoUpgradeUI',
  'mihomoProxyDelay',
  'mihomoGroupDelay',
  'patchMihomoConfig',
  'mihomoSmartGroupWeights',
  'mihomoSmartFlushCache',
  'queryTrafficUsageOverview',
  'queryTrafficUsageBreakdown',
  'importTrafficUsage',
  'clearTrafficUsage',
  // AutoRun
  'checkAutoRun',
  'enableAutoRun',
  'disableAutoRun',
  // Config
  'getAppConfig',
  'patchAppConfig',
  'importMcpAgent',
  'getControledMihomoConfig',
  'patchControledMihomoConfig',
  'setControlDns',
  'takeDnsOverrideAutoDisabledNotice',
  'resetAppConfig',
  // Profile
  'getProfileConfig',
  'setProfileConfig',
  'getCurrentProfileItem',
  'getProfileItem',
  'getProfileStr',
  'getProfileImportInfo',
  'setProfileStr',
  'addProfileItem',
  'removeProfileItem',
  'updateProfileItem',
  'changeCurrentProfile',
  'addProfileUpdater',
  'removeProfileUpdater',
  // Override
  'getOverrideConfig',
  'setOverrideConfig',
  'getOverrideItem',
  'addOverrideItem',
  'removeOverrideItem',
  'updateOverrideItem',
  'getOverride',
  'setOverride',
  // File
  'getFileStr',
  'setFileStr',
  'convertMrsRuleset',
  'getRuntimeConfig',
  'getRuntimeConfigStr',
  'getSmartOverrideContent',
  'getRuleStr',
  'setRuleStr',
  'getLocalConfig',
  'getLocalNode',
  'createLocalNodes',
  'saveLocalNode',
  'removeLocalNode',
  'getLocalProxyGroup',
  'getLocalRulesEditor',
  'saveLocalRules',
  'saveLocalRuleProvider',
  'createLocalProxyGroup',
  'saveLocalProxyGroup',
  'removeLocalProxyGroup',
  'reorderLocalProxyGroups',
  'saveLocalProvider',
  'previewLocalConfig',
  'exportLocalConfig',
  'getFilePath',
  'readTextFile',
  'readImageFileDataURL',
  'openFile',
  // Core
  'restartCore',
  'getSmartModelStatus',
  'downloadSmartModel',
  'mihomoHotReloadConfig',
  'startMonitor',
  'quitWithoutCore',
  // System
  'triggerSysProxy',
  'grantTunPermissions',
  'checkAdminPrivileges',
  'restartAsAdmin',
  'checkMihomoCorePermissions',
  'requestTunPermissions',
  'checkHighPrivilegeCore',
  'showTunPermissionDialog',
  'showErrorDialog',
  'openUWPTool',
  'setupFirewall',
  'getInterfaces',
  'setNativeTheme',
  'copyEnv',
  // Update
  'checkUpdate',
  'downloadAndInstallUpdate',
  'getVersion',
  'platform',
  'fetchMihomoTags',
  'installSpecificMihomoCore',
  'clearMihomoVersionCache',
  // Backup
  'webdavBackup',
  'webdavRestore',
  'listWebdavBackups',
  'webdavDelete',
  'reinitWebdavBackupScheduler',
  'exportLocalBackup',
  'importLocalBackup',
  // SubStore
  'startSubStoreFrontendServer',
  'stopSubStoreFrontendServer',
  'startSubStoreBackendServer',
  'stopSubStoreBackendServer',
  'ensureSubStoreServices',
  'downloadSubStore',
  'subStorePort',
  'subStoreFrontendPort',
  'subStoreSubs',
  'subStoreCollections',
  'shouldUseSubStoreNativeView',
  'showSubStoreView',
  'hideSubStoreView',
  // Theme
  'resolveThemes',
  'fetchThemes',
  'importThemes',
  'readTheme',
  'writeTheme',
  'applyTheme',
  // Tray
  'showTrayIcon',
  'closeTrayIcon',
  'updateTrayIcon',
  'updateTrayIconImmediate',
  'getTrayTrafficStyle',
  // Window
  'showMainWindow',
  'closeMainWindow',
  'triggerMainWindow',
  'showFloatingWindow',
  'closeFloatingWindow',
  'recreateFloatingWindow',
  'showContextMenu',
  'setTitleBarOverlay',
  'setAlwaysOnTop',
  'isAlwaysOnTop',
  'openDevTools',
  'createHeapSnapshot',
  'relaunchApp',
  'quitApp',
  // Shortcut
  'registerShortcut',
  // Plugin
  'getPluginConfig',
  'previewPlugin',
  'installPlugin',
  'loginPlugin',
  'removePlugin',
  'updatePluginProfile',
  'patchPluginItem',
  // Misc
  'getGistUrl',
  'generateGistAgeKeyPair',
  'exportGistAgeSecretKey',
  'fetchIPInfo',
  'measureLatency',
  'getImageDataURL',
  'getAppInfo',
  'changeLanguage'
] as const

// 允许的 on/removeListener channels 白名单
const validListenChannels = [
  'mihomoLogs',
  'mihomoConnections',
  'mihomoTraffic',
  'mihomoMemory',
  'appConfigUpdated',
  'controledMihomoConfigUpdated',
  'profileConfigUpdated',
  'groupsUpdated',
  'rulesUpdated',
  'localConfigUpdated',
  'overrideConfigUpdated',
  'proxyProvidersUpdated',
  'ruleProvidersUpdated',
  'core-started',
  'updateDownloadProgress',
  'pluginConfigUpdated',
  'openPluginFile',
  'dnsOverrideAutoDisabled'
] as const

// 允许的 send channels 白名单
const validSendChannels = [
  'updateTrayMenu',
  'updateFloatingWindow',
  'trayIconUpdate',
  'rendererFirstContentReady'
] as const

type InvokeChannel = (typeof validInvokeChannels)[number]
type ListenChannel = (typeof validListenChannels)[number]
type SendChannel = (typeof validSendChannels)[number]

type IpcListener = (event: Electron.IpcRendererEvent, ...args: unknown[]) => void
type IpcUnsubscribe = () => void

// contextBridge 每次把渲染层函数传进 preload 世界时都会生成一个新的代理包装，
// on() 与 removeListener() 收到的包装对象并不相同，跨调用按引用匹配永远无法移除监听器。
// 监听器残留后组件卸载仍在消费 IPC 消息（连接页每秒收到全量连接列表），
// 对已卸载组件持续 dispatch，update 挂在 React 内部队列上无人消费，内存无界增长。
// 因此 on() 返回一个取消闭包，闭包捕获本次实际注册进 ipcRenderer 的代理，跨调用移除可靠。
const listenerMap = new Map<ListenChannel, Set<IpcListener>>()

// 安全的 IPC API，只暴露白名单内的 channels
const electronAPI = {
  ipcRenderer: {
    invoke: (channel: InvokeChannel, ...args: unknown[]): Promise<unknown> => {
      if (validInvokeChannels.includes(channel)) {
        return ipcRenderer.invoke(channel, ...args)
      }
      return Promise.reject(new Error(`Invalid invoke channel: ${channel}`))
    },
    send: (channel: SendChannel, ...args: unknown[]): void => {
      if (validSendChannels.includes(channel)) {
        ipcRenderer.send(channel, ...args)
      }
    },
    on: (channel: ListenChannel, listener: IpcListener): IpcUnsubscribe => {
      if (validListenChannels.includes(channel)) {
        ipcRenderer.on(channel, listener)
        let byChannel = listenerMap.get(channel)
        if (!byChannel) {
          byChannel = new Set()
          listenerMap.set(channel, byChannel)
        }
        byChannel.add(listener)
        return () => {
          ipcRenderer.removeListener(channel, listener)
          byChannel.delete(listener)
          if (byChannel.size === 0) {
            listenerMap.delete(channel)
          }
        }
      }
      return () => {}
    },
    removeListener: (channel: ListenChannel, listener: IpcListener): void => {
      if (validListenChannels.includes(channel)) {
        // 仅移除同一次调用注册的监听器。跨调用场景请使用 on() 返回的取消闭包，
        // 因为 contextBridge 每次传函数都会生成新代理，这里无法匹配旧代理。
        ipcRenderer.removeListener(channel, listener)
        listenerMap.get(channel)?.delete(listener)
      }
    },
    removeAllListeners: (channel: ListenChannel): void => {
      if (validListenChannels.includes(channel)) {
        const listeners = listenerMap.get(channel)
        if (listeners) {
          listeners.forEach((listener) => {
            ipcRenderer.removeListener(channel, listener)
          })
          listeners.clear()
        }
      }
    }
  },
  process: {
    platform: process.platform
  }
}

const api = {
  webUtils: webUtils
}

const MAIN_WINDOW_HEALTH_PROBE_CHANNEL = 'mainWindowHealthProbe'
const MAIN_WINDOW_HEALTH_REPORT_CHANNEL = 'mainWindowHealthReport'
const DEFAULT_STALL_TIMEOUT_MS = 650
const DEFAULT_EMPTY_ROOT_RECHECK_MS = 250

export interface MainWindowHealthReport {
  probeId: number
  status: 'healthy' | 'empty-root' | 'raf-stalled' | 'skipped-hidden'
  hasRootContent: boolean
}

type HealthProbeIpcListener = (_event: unknown, payload: unknown) => void

export interface MainWindowHealthProbeIpc {
  on: (channel: string, listener: HealthProbeIpcListener) => unknown
  removeListener?: (channel: string, listener: HealthProbeIpcListener) => unknown
  off?: (channel: string, listener: HealthProbeIpcListener) => unknown
  send: (channel: string, report: MainWindowHealthReport) => unknown
}

export interface MainWindowHealthProbeWindow {
  requestAnimationFrame: (callback: () => void) => number
  cancelAnimationFrame: (handle: number) => void
}

export interface MainWindowHealthProbeDocument {
  readonly visibilityState?: string
  readonly hidden?: boolean
  getElementById: (elementId: string) => { readonly childElementCount: number } | null | undefined
  addEventListener: (type: 'visibilitychange', listener: () => void) => unknown
  removeEventListener: (type: 'visibilitychange', listener: () => void) => unknown
}

export interface MainWindowHealthProbeEnv {
  ipcRenderer?: MainWindowHealthProbeIpc
  window?: MainWindowHealthProbeWindow
  document?: MainWindowHealthProbeDocument
  stallTimeoutMs?: number
  emptyRootRecheckMs?: number
}

function isHealthProbePayload(payload: unknown): payload is { probeId: number } {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    typeof (payload as { probeId?: unknown }).probeId === 'number' &&
    Number.isFinite((payload as { probeId: number }).probeId)
  )
}

// 私有合成帧 + DOM 挂载健康探针：仅在 preload 内部直连原生 ipcRenderer，不暴露给渲染层白名单。
export function installMainWindowHealthProbe(env?: MainWindowHealthProbeEnv): () => void {
  const ipc: MainWindowHealthProbeIpc | undefined = env?.ipcRenderer ?? ipcRenderer
  const win: MainWindowHealthProbeWindow | undefined =
    env?.window ?? (typeof window !== 'undefined' ? window : undefined)
  const doc: MainWindowHealthProbeDocument | undefined =
    env?.document ?? (typeof document !== 'undefined' ? document : undefined)

  if (!ipc || typeof ipc.on !== 'function' || typeof ipc.send !== 'function' || !win || !doc) {
    return () => {}
  }

  const stallTimeoutMs = env?.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS
  const emptyRootRecheckMs = env?.emptyRootRecheckMs ?? DEFAULT_EMPTY_ROOT_RECHECK_MS

  const isDocumentHidden = (): boolean => {
    return doc.visibilityState === 'hidden' || doc.hidden === true
  }

  const hasMountedRoot = (): boolean => {
    const root = doc.getElementById('root')
    return Boolean(root && root.childElementCount > 0)
  }

  let cancelActiveProbe: (() => void) | null = null

  const onProbe: HealthProbeIpcListener = (_event, payload) => {
    if (!isHealthProbePayload(payload)) {
      return
    }

    const { probeId } = payload

    if (cancelActiveProbe) {
      cancelActiveProbe()
      cancelActiveProbe = null
    }

    if (isDocumentHidden()) {
      ipc.send(MAIN_WINDOW_HEALTH_REPORT_CHANNEL, {
        probeId,
        status: 'skipped-hidden',
        hasRootContent: hasMountedRoot()
      })
      return
    }

    let settled = false
    let raf1Id: number | null = null
    let raf2Id: number | null = null
    let stallTimer: ReturnType<typeof setTimeout> | null = null
    let recheckTimer: ReturnType<typeof setTimeout> | null = null
    let listeningVisibility = false

    const onVisibilityChange = (): void => {
      if (settled) return
      if (isDocumentHidden()) {
        finish('skipped-hidden', hasMountedRoot())
      }
    }

    const cleanup = (): void => {
      if (settled) return
      settled = true
      if (raf1Id !== null) {
        win.cancelAnimationFrame(raf1Id)
        raf1Id = null
      }
      if (raf2Id !== null) {
        win.cancelAnimationFrame(raf2Id)
        raf2Id = null
      }
      if (stallTimer !== null) {
        clearTimeout(stallTimer)
        stallTimer = null
      }
      if (recheckTimer !== null) {
        clearTimeout(recheckTimer)
        recheckTimer = null
      }
      if (listeningVisibility) {
        listeningVisibility = false
        doc.removeEventListener('visibilitychange', onVisibilityChange)
      }
      if (cancelActiveProbe === cleanup) {
        cancelActiveProbe = null
      }
    }

    const finish = (status: MainWindowHealthReport['status'], hasRootContent: boolean): void => {
      if (settled) return
      cleanup()
      ipc.send(MAIN_WINDOW_HEALTH_REPORT_CHANNEL, {
        probeId,
        status,
        hasRootContent
      })
    }

    cancelActiveProbe = cleanup
    doc.addEventListener('visibilitychange', onVisibilityChange)
    listeningVisibility = true

    stallTimer = setTimeout(() => {
      stallTimer = null
      if (settled) return
      finish(isDocumentHidden() ? 'skipped-hidden' : 'raf-stalled', hasMountedRoot())
    }, stallTimeoutMs)

    const firstRafId = win.requestAnimationFrame(() => {
      raf1Id = null
      if (settled) return
      if (isDocumentHidden()) {
        finish('skipped-hidden', hasMountedRoot())
        return
      }

      const secondRafId = win.requestAnimationFrame(() => {
        raf2Id = null
        if (settled) return

        if (stallTimer !== null) {
          clearTimeout(stallTimer)
          stallTimer = null
        }

        if (isDocumentHidden()) {
          finish('skipped-hidden', hasMountedRoot())
          return
        }

        if (hasMountedRoot()) {
          finish('healthy', true)
          return
        }

        recheckTimer = setTimeout(() => {
          recheckTimer = null
          if (settled) return
          if (isDocumentHidden()) {
            finish('skipped-hidden', hasMountedRoot())
            return
          }
          if (hasMountedRoot()) {
            finish('healthy', true)
            return
          }
          finish('empty-root', false)
        }, emptyRootRecheckMs)
      })

      if (!settled) {
        raf2Id = secondRafId
      }
    })

    if (!settled) {
      raf1Id = firstRafId
    }
  }

  ipc.on(MAIN_WINDOW_HEALTH_PROBE_CHANNEL, onProbe)

  return () => {
    if (cancelActiveProbe) {
      cancelActiveProbe()
      cancelActiveProbe = null
    }
    if (typeof ipc.removeListener === 'function') {
      ipc.removeListener(MAIN_WINDOW_HEALTH_PROBE_CHANNEL, onProbe)
    } else if (typeof ipc.off === 'function') {
      ipc.off(MAIN_WINDOW_HEALTH_PROBE_CHANNEL, onProbe)
    }
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  installMainWindowHealthProbe()
}

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI)
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else if (typeof window !== 'undefined') {
  // @ts-ignore (define in dts)
  window.electron = electronAPI
  // @ts-ignore (define in dts)
  window.api = api
}
