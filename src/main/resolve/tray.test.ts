import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { writeClipboardText } from '../utils/clipboard'
import {
  closeTrayIcon,
  copyEnv,
  createTray,
  showTrayIcon,
  updateTrayIcon,
  updateTrayIconImmediate
} from './tray'

interface MockTrayInstance {
  initialImage: unknown
  setContextMenu: ReturnType<typeof vi.fn>
  setToolTip: ReturnType<typeof vi.fn>
  setIgnoreDoubleClickEvents: ReturnType<typeof vi.fn>
  setImage: ReturnType<typeof vi.fn>
  addListener: ReturnType<typeof vi.fn>
  handlers: Map<string, (...args: unknown[]) => unknown>
  popUpContextMenu: ReturnType<typeof vi.fn>
  destroy: ReturnType<typeof vi.fn>
}

const mocks = vi.hoisted(() => {
  const trayInstances: MockTrayInstance[] = []
  const createMockImage = (label: string, height = 512) => ({
    label,
    height,
    isEmpty: () => false,
    getSize: () => ({ width: height, height }),
    resize: vi.fn(({ height: nextHeight }: { height: number }) =>
      createMockImage(`${label}@${nextHeight}`, nextHeight)
    ),
    setTemplateImage: vi.fn(),
    toPNG: () => Buffer.from(label)
  })

  const Tray = vi.fn(function (this: unknown, initialImage: unknown) {
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    const instance: MockTrayInstance = {
      initialImage,
      setContextMenu: vi.fn(),
      setToolTip: vi.fn(),
      setIgnoreDoubleClickEvents: vi.fn(),
      setImage: vi.fn(),
      addListener: vi.fn((event: string, listener: (...args: unknown[]) => unknown) => {
        handlers.set(event, listener)
      }),
      handlers,
      popUpContextMenu: vi.fn(),
      destroy: vi.fn()
    }
    trayInstances.push(instance)
    return instance
  })

  const ipcListeners = new Map<string, (...args: unknown[]) => unknown>()

  return {
    Tray,
    trayInstances,
    ipcListeners,
    ipcOn: vi.fn((channel: string, listener: (...args: unknown[]) => unknown) => {
      ipcListeners.set(channel, listener)
    }),
    ipcRemoveAllListeners: vi.fn((channel: string) => {
      ipcListeners.delete(channel)
    }),
    createMockImage,
    createFromPath: vi.fn((iconPath: string) => createMockImage(iconPath, 512)),
    buildFromTemplate: vi.fn((template: unknown) => ({ template })),
    getAppConfig: vi.fn(),
    getControledMihomoConfig: vi.fn(),
    triggerMainWindow: vi.fn()
  }
})

vi.mock('electron', () => ({
  app: { getPath: vi.fn(), quit: vi.fn() },
  ipcMain: {
    on: mocks.ipcOn,
    removeAllListeners: mocks.ipcRemoveAllListeners,
    emit: (channel: string, ...args: unknown[]) => {
      void mocks.ipcListeners.get(channel)?.({}, ...args)
    }
  },
  Menu: { buildFromTemplate: mocks.buildFromTemplate },
  nativeImage: {
    createFromPath: mocks.createFromPath,
    createFromDataURL: vi.fn((url: string) => mocks.createMockImage(url, 64)),
    createEmpty: vi.fn(() => ({
      isEmpty: () => true,
      addRepresentation: vi.fn(),
      setTemplateImage: vi.fn()
    }))
  },
  shell: {},
  systemPreferences: {},
  Tray: mocks.Tray
}))
vi.mock('i18next', () => ({ t: (key: string) => key }))
vi.mock('../config', () => ({
  changeCurrentProfile: vi.fn(),
  getAppConfig: mocks.getAppConfig,
  getControledMihomoConfig: mocks.getControledMihomoConfig,
  getProfileConfig: vi.fn(async () => ({ items: [] })),
  patchAppConfig: vi.fn(),
  patchControledMihomoConfig: vi.fn()
}))
vi.mock('../core/mihomoApi', () => ({
  mihomoChangeProxy: vi.fn(),
  mihomoCloseAllConnections: vi.fn(),
  mihomoGroups: vi.fn(async () => []),
  mihomoProxyDelay: vi.fn(),
  patchMihomoConfig: vi.fn(),
  getTrayIconStatus: vi.fn(),
  calculateTrayIconStatus: (sysProxyEnabled: boolean, tunEnabled: boolean) => {
    if (sysProxyEnabled && tunEnabled) return 'red'
    if (sysProxyEnabled) return 'blue'
    if (tunEnabled) return 'green'
    return 'white'
  }
}))
vi.mock('../window', () => ({
  mainWindow: null,
  showMainWindow: vi.fn(),
  triggerMainWindow: mocks.triggerMainWindow
}))
vi.mock('../utils/dirs', () => ({
  dataDir: vi.fn(),
  logDir: vi.fn(),
  mihomoCoreDir: vi.fn(),
  mihomoWorkDir: vi.fn()
}))
vi.mock('../sys/sysproxy', () => ({ triggerSysProxy: vi.fn() }))
vi.mock('../core/manager', () => ({
  quitWithoutCore: vi.fn(),
  checkMihomoCorePermissions: vi.fn(),
  isElevationCancelledError: vi.fn(() => false),
  requestTunPermissions: vi.fn(),
  restartAsAdmin: vi.fn()
}))
vi.mock('../utils/logger', () => ({
  trayLogger: { debug: vi.fn(async () => {}), error: vi.fn(async () => {}) }
}))
vi.mock('../utils/clipboard', () => ({ writeClipboardText: vi.fn() }))
vi.mock('./floatingWindow', () => ({ floatingWindow: null, triggerFloatingWindow: vi.fn() }))
vi.mock('../../../resources/icon.ico?asset', () => ({ default: 'icon.ico' }))
vi.mock('../../../resources/icon_blue.ico?asset', () => ({ default: 'icon_blue.ico' }))
vi.mock('../../../resources/icon_red.ico?asset', () => ({ default: 'icon_red.ico' }))
vi.mock('../../../resources/icon_green.ico?asset', () => ({ default: 'icon_green.ico' }))
vi.mock('../../../resources/icon.png?asset', () => ({ default: 'icon.png' }))
vi.mock('../../../resources/icon_blue.png?asset', () => ({ default: 'icon_blue.png' }))
vi.mock('../../../resources/icon_red.png?asset', () => ({ default: 'icon_red.png' }))
vi.mock('../../../resources/icon_green.png?asset', () => ({ default: 'icon_green.png' }))
vi.mock('../../../resources/iconTemplate.png?asset', () => ({ default: 'iconTemplate.png' }))

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')

describe('Linux tray initialization and icon deduplication', () => {
  beforeEach(async () => {
    Object.defineProperty(process, 'platform', { configurable: true, value: 'linux' })
    await closeTrayIcon()
    mocks.trayInstances.length = 0
    vi.clearAllMocks()
    mocks.getAppConfig.mockResolvedValue({
      sysProxy: { enable: false },
      disableTrayIconColor: false,
      swapTrayClick: false
    })
    mocks.getControledMihomoConfig.mockResolvedValue({
      mode: 'rule',
      tun: { enable: false }
    })
  })

  afterEach(async () => {
    await closeTrayIcon()
    if (originalPlatform) {
      Object.defineProperty(process, 'platform', originalPlatform)
    }
  })

  it('creates Linux tray once with the downscaled final status icon and no post-init setImage', async () => {
    mocks.getControledMihomoConfig.mockResolvedValue({
      mode: 'rule',
      tun: { enable: true }
    })

    await createTray()

    expect(mocks.trayInstances).toHaveLength(1)
    const instance = mocks.trayInstances[0]
    expect(instance.initialImage).toMatchObject({
      label: 'icon_green.png@64',
      height: 64
    })
    expect(instance.setContextMenu).toHaveBeenCalledTimes(1)
    expect(instance.setToolTip).toHaveBeenCalledTimes(1)
    expect(instance.setImage).not.toHaveBeenCalled()
  })

  it('skips redundant setImage when only tooltip changes and updates setImage when status changes', async () => {
    await createTray()
    const instance = mocks.trayInstances[0]

    mocks.getControledMihomoConfig.mockResolvedValue({
      mode: 'global',
      tun: { enable: false }
    })
    await updateTrayIcon()

    expect(instance.setImage).not.toHaveBeenCalled()
    expect(instance.setToolTip).toHaveBeenLastCalledWith(expect.stringContaining('tray.globalMode'))

    updateTrayIconImmediate(true, false)
    await vi.waitFor(() => expect(instance.setImage).toHaveBeenCalledTimes(1))
    expect(instance.setImage).toHaveBeenLastCalledWith(
      expect.objectContaining({ label: 'icon_blue.png@64', height: 64 })
    )
  })

  it('coalesces concurrent createTray calls and resets image state on closeTrayIcon', async () => {
    await Promise.all([createTray(), showTrayIcon()])
    expect(mocks.trayInstances).toHaveLength(1)

    await closeTrayIcon()
    expect(mocks.trayInstances[0].destroy).toHaveBeenCalledTimes(1)

    await showTrayIcon()
    expect(mocks.trayInstances).toHaveLength(2)
    expect(mocks.trayInstances[1].setImage).not.toHaveBeenCalled()
  })

  it('restores macOS status icon without clobbering when trayIconUpdate disables traffic mode', async () => {
    Object.defineProperty(process, 'platform', { configurable: true, value: 'darwin' })
    mocks.getAppConfig.mockResolvedValue({
      useDockIcon: true,
      sysProxy: { enable: true },
      disableTrayIconColor: false,
      swapTrayClick: false
    })

    await createTray()
    const instance = mocks.trayInstances[0]
    expect(instance.initialImage).toMatchObject({ label: 'icon_blue.png@16', height: 16 })

    const onTrayIconUpdate = mocks.ipcListeners.get('trayIconUpdate')
    expect(onTrayIconUpdate).toBeTypeOf('function')

    await onTrayIconUpdate?.({}, 'data:image/png;base64,traffic', true, false)
    expect(instance.setImage).toHaveBeenLastCalledWith(
      expect.objectContaining({ label: 'data:image/png;base64,traffic@16', height: 16 })
    )

    await Promise.all([
      onTrayIconUpdate?.({}, 'data:image/png;base64,fallback', false, false),
      updateTrayIcon()
    ])
    expect(instance.setImage).toHaveBeenLastCalledWith(
      expect.objectContaining({ label: 'icon_blue.png@16', height: 16 })
    )
  })
})

describe('macOS tray secondary click (#1907)', () => {
  beforeEach(async () => {
    Object.defineProperty(process, 'platform', { configurable: true, value: 'darwin' })
    await closeTrayIcon()
    mocks.trayInstances.length = 0
    vi.clearAllMocks()
    mocks.getAppConfig.mockResolvedValue({
      useDockIcon: true,
      swapTrayClick: false,
      sysProxy: { enable: false }
    })
    mocks.getControledMihomoConfig.mockResolvedValue({
      mode: 'rule',
      tun: { enable: false }
    })
  })

  async function click(payload: { ctrlKey: boolean }): Promise<MockTrayInstance> {
    const instance = mocks.trayInstances[0]
    const handler = instance.handlers.get('click')
    expect(handler).toBeTypeOf('function')
    await handler?.(payload)
    return instance
  }

  it('opens the tray menu on Control+click', async () => {
    await createTray()

    const instance = await click({ ctrlKey: true })

    expect(mocks.triggerMainWindow).not.toHaveBeenCalled()
    expect(instance.popUpContextMenu).toHaveBeenCalledTimes(1)
  })

  it('keeps a plain click toggling the main window', async () => {
    await createTray()

    const instance = await click({ ctrlKey: false })

    expect(mocks.triggerMainWindow).toHaveBeenCalledTimes(1)
    expect(instance.popUpContextMenu).not.toHaveBeenCalled()
  })

  it('treats Control+click as the swapped secondary click', async () => {
    mocks.getAppConfig.mockResolvedValue({
      useDockIcon: true,
      swapTrayClick: true,
      sysProxy: { enable: false }
    })
    await createTray()

    const instance = await click({ ctrlKey: true })

    expect(mocks.triggerMainWindow).toHaveBeenCalledTimes(1)
    expect(instance.popUpContextMenu).not.toHaveBeenCalled()
  })
})

describe('copy env with the mixed port turned off (#1572)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getAppConfig.mockResolvedValue({ sysProxy: { enable: false } })
  })

  it('uses the mixed port while it is on', async () => {
    mocks.getControledMihomoConfig.mockResolvedValue({ 'mixed-port': 7890, port: 7892 })
    await copyEnv('bash')
    expect(writeClipboardText).toHaveBeenCalledWith(
      'export https_proxy=http://127.0.0.1:7890 http_proxy=http://127.0.0.1:7890 all_proxy=http://127.0.0.1:7890'
    )
  })

  it('uses the HTTP port instead of port 0', async () => {
    mocks.getControledMihomoConfig.mockResolvedValue({
      'mixed-port': 0,
      'socks-port': 7891,
      port: 7892
    })
    await copyEnv('bash')
    expect(writeClipboardText).toHaveBeenCalledWith(
      'export https_proxy=http://127.0.0.1:7892 http_proxy=http://127.0.0.1:7892 all_proxy=http://127.0.0.1:7892'
    )
  })

  it('falls back to a socks5 URL when only the SOCKS port is on', async () => {
    mocks.getControledMihomoConfig.mockResolvedValue({
      'mixed-port': 0,
      'socks-port': 7891,
      port: 0
    })
    await copyEnv('powershell')
    expect(writeClipboardText).toHaveBeenCalledWith(
      '$env:HTTP_PROXY="socks5://127.0.0.1:7891"; $env:HTTPS_PROXY="socks5://127.0.0.1:7891"'
    )
  })

  it('throws without writing the clipboard when no proxy port is enabled', async () => {
    mocks.getControledMihomoConfig.mockResolvedValue({
      'mixed-port': 0,
      'socks-port': 0,
      port: 0
    })

    await expect(copyEnv('bash')).rejects.toThrow('sysproxy.error.noProxyPort')
    expect(writeClipboardText).not.toHaveBeenCalled()
  })
})
