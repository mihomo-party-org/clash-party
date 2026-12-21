import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  subscribeNotification: vi.fn(),
  send: vi.fn(),
  window: { mainWindow: null as null | { webContents: { send: (...args: unknown[]) => void } } }
}))

vi.mock('electron', () => ({
  systemPreferences: { subscribeNotification: mocks.subscribeNotification }
}))
vi.mock('../window', () => ({
  get mainWindow() {
    return mocks.window.mainWindow
  }
}))

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
const setPlatform = (value: string): void => {
  Object.defineProperty(process, 'platform', { configurable: true, value })
}

describe('menu bar appearance changes (#2196)', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    mocks.subscribeNotification.mockReturnValue(7)
    mocks.window.mainWindow = { webContents: { send: mocks.send } }
  })

  afterEach(() => {
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform)
  })

  it('tells the renderer to redraw the tray traffic icon when macOS switches Light/Dark', async () => {
    setPlatform('darwin')
    const { watchMenuBarAppearance } = await import('./menuBarAppearance')

    watchMenuBarAppearance()
    watchMenuBarAppearance()

    expect(mocks.subscribeNotification).toHaveBeenCalledTimes(1)
    expect(mocks.subscribeNotification).toHaveBeenCalledWith(
      'AppleInterfaceThemeChangedNotification',
      expect.any(Function)
    )
    const onChange = mocks.subscribeNotification.mock.calls[0][1] as () => void
    onChange()
    expect(mocks.send).toHaveBeenCalledWith('menuBarAppearanceChanged')
  })

  it('does nothing when the main window is gone', async () => {
    setPlatform('darwin')
    const { watchMenuBarAppearance } = await import('./menuBarAppearance')
    watchMenuBarAppearance()
    mocks.window.mainWindow = null

    expect(() => (mocks.subscribeNotification.mock.calls[0][1] as () => void)()).not.toThrow()
    expect(mocks.send).not.toHaveBeenCalled()
  })

  it('does not subscribe on other platforms', async () => {
    setPlatform('win32')
    const { watchMenuBarAppearance } = await import('./menuBarAppearance')
    watchMenuBarAppearance()
    expect(mocks.subscribeNotification).not.toHaveBeenCalled()
  })
})
