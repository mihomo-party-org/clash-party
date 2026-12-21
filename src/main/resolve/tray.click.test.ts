import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createTray } from './tray'

type TrayClickHandler = (event?: { ctrlKey?: boolean }) => Promise<void>

const mocks = vi.hoisted(() => {
  class MockTray {
    handlers = new Map<string, TrayClickHandler>()
    instancePopUpContextMenu = vi.fn()
    static latest: MockTray | null = null

    constructor() {
      MockTray.latest = this
    }

    addListener(event: string, handler: TrayClickHandler): void {
      this.handlers.set(event, handler)
    }

    setIgnoreDoubleClickEvents = vi.fn()
    setToolTip = vi.fn()
    setImage = vi.fn()
    setContextMenu = vi.fn()
    destroy = vi.fn()

    popUpContextMenu(menu: unknown): void {
      this.instancePopUpContextMenu(menu)
    }
  }

  const mockImage = {
    resize: () => mockImage,
    setTemplateImage: () => {},
    isEmpty: () => false,
    getSize: () => ({ width: 32, height: 32 })
  }

  return {
    MockTray,
    mockImage,
    getAppConfig: vi.fn(),
    triggerMainWindow: vi.fn(),
    buildFromTemplate: vi.fn((template: unknown) => template)
  }
})

vi.mock('electron', () => ({
  app: { getPath: vi.fn(), quit: vi.fn(), relaunch: vi.fn() },
  ipcMain: { on: vi.fn(), emit: vi.fn(), removeAllListeners: vi.fn() },
  Menu: { buildFromTemplate: mocks.buildFromTemplate },
  nativeImage: {
    createFromPath: () => mocks.mockImage,
    createFromDataURL: () => mocks.mockImage,
    createFromBuffer: () => mocks.mockImage,
    createEmpty: () => mocks.mockImage
  },
  shell: {},
  systemPreferences: {},
  Tray: mocks.MockTray
}))
vi.mock('i18next', () => ({ t: (key: string) => key }))
vi.mock('../config', () => ({
  changeCurrentProfile: vi.fn(),
  getAppConfig: mocks.getAppConfig,
  getControledMihomoConfig: vi.fn(async () => ({ mode: 'rule', tun: { enable: false } })),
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
  getTrayIconStatus: vi.fn(async () => 'white'),
  calculateTrayIconStatus: vi.fn(() => 'white')
}))
vi.mock('../window', () => ({
  mainWindow: { webContents: { send: vi.fn() } },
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
  requestTunPermissions: vi.fn(),
  restartAsAdmin: vi.fn()
}))
vi.mock('../utils/logger', () => ({
  trayLogger: {
    debug: vi.fn(async () => {}),
    error: vi.fn(async () => {}),
    warn: vi.fn(async () => {})
  }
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

const platform = Object.getOwnPropertyDescriptor(process, 'platform')

function appConfig(swapTrayClick: boolean): Record<string, unknown> {
  return {
    useDockIcon: true,
    swapTrayClick,
    sysProxy: { enable: false },
    proxyInTray: false,
    envType: ['bash']
  }
}

async function emitTrayEvent(event: string, payload?: { ctrlKey?: boolean }): Promise<void> {
  const tray = mocks.MockTray.latest
  expect(tray).not.toBeNull()
  const handler = tray?.handlers.get(event)
  expect(handler).toBeTypeOf('function')
  await handler?.(payload)
}

beforeEach(() => {
  Object.defineProperty(process, 'platform', { configurable: true, value: 'darwin' })
  vi.clearAllMocks()
  mocks.MockTray.latest = null
  mocks.getAppConfig.mockResolvedValue(appConfig(false))
})

afterEach(() => {
  if (platform) Object.defineProperty(process, 'platform', platform)
})

it('opens the tray menu on Control+click on macOS (#1907)', async () => {
  await createTray()

  // Electron reports Control+click as a click event carrying ctrlKey, and
  // the handler used to ignore the modifier entirely.
  await emitTrayEvent('click', { ctrlKey: true })

  expect(mocks.triggerMainWindow).not.toHaveBeenCalled()
  expect(mocks.MockTray.latest?.instancePopUpContextMenu).toHaveBeenCalledTimes(1)
})

it('keeps plain click toggling the main window by default', async () => {
  await createTray()

  await emitTrayEvent('click', { ctrlKey: false })

  expect(mocks.triggerMainWindow).toHaveBeenCalledTimes(1)
  expect(mocks.MockTray.latest?.instancePopUpContextMenu).not.toHaveBeenCalled()
})

it('opens the tray menu on right-click on macOS', async () => {
  await createTray()

  await emitTrayEvent('right-click')

  expect(mocks.triggerMainWindow).not.toHaveBeenCalled()
  expect(mocks.MockTray.latest?.instancePopUpContextMenu).toHaveBeenCalledTimes(1)
})

it('honors swapTrayClick captured when the tray is created', async () => {
  // Toggling the setting destroys and recreates the tray, so the handlers keep
  // using the value from creation time instead of re-reading it on every click.
  mocks.getAppConfig.mockResolvedValue(appConfig(true))
  await createTray()

  await emitTrayEvent('click', { ctrlKey: false })
  expect(mocks.MockTray.latest?.instancePopUpContextMenu).toHaveBeenCalledTimes(1)
  expect(mocks.triggerMainWindow).not.toHaveBeenCalled()

  await emitTrayEvent('right-click')
  expect(mocks.triggerMainWindow).toHaveBeenCalledTimes(1)
})
