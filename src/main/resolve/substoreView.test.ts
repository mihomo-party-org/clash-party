import { EventEmitter } from 'events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  hideSubStoreView,
  isAllowedSubStoreUrl,
  normalizeBounds,
  shouldUseSubStoreNativeView,
  showSubStoreView
} from './substoreView'

type WindowOpenHandler = (details: { url: string }) => { action: 'deny' }

interface FakeWebContents extends EventEmitter {
  destroyed: boolean
  openHandler: WindowOpenHandler | undefined
  loadURL: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
  isDestroyed: ReturnType<typeof vi.fn>
  setWindowOpenHandler: ReturnType<typeof vi.fn>
}

interface FakeView {
  options: unknown
  webContents: FakeWebContents
  setBounds: ReturnType<typeof vi.fn>
  setVisible: ReturnType<typeof vi.fn>
}

interface FakeOwnerWebContents extends EventEmitter {
  destroyed: boolean
  isDestroyed: () => boolean
}

interface FakeWindow extends EventEmitter {
  destroyed: boolean
  isDestroyed: () => boolean
  webContents: FakeOwnerWebContents
  contentView: {
    addChildView: ReturnType<typeof vi.fn>
    removeChildView: ReturnType<typeof vi.fn>
  }
}

const h = vi.hoisted(() => ({
  views: [] as FakeView[],
  checkAdminPrivileges: vi.fn(),
  openExternal: vi.fn(),
  warn: vi.fn(),
  loadURLImpl: vi.fn(),
  port: 14122,
  mainWindow: null as FakeWindow | null
}))

vi.mock('electron', async () => {
  const { EventEmitter } = await import('events')
  class FakeWebContentsClass extends EventEmitter {
    destroyed = false
    openHandler: WindowOpenHandler | undefined
    loadURL = vi.fn((url: string) => h.loadURLImpl(url))
    close = vi.fn(() => {
      this.destroyed = true
    })
    isDestroyed = vi.fn(() => this.destroyed)
    setWindowOpenHandler = vi.fn((handler: WindowOpenHandler) => {
      this.openHandler = handler
    })
  }

  class FakeWebContentsView {
    options: unknown
    webContents = new FakeWebContentsClass()
    setBounds = vi.fn()
    setVisible = vi.fn()

    constructor(options: unknown) {
      this.options = options
      h.views.push(this)
    }
  }

  return {
    WebContentsView: FakeWebContentsView,
    shell: { openExternal: h.openExternal }
  }
})
vi.mock('../core/admin', () => ({ checkAdminPrivileges: h.checkAdminPrivileges }))
vi.mock('../utils/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: h.warn,
    error: vi.fn(),
    debug: vi.fn()
  })
}))
vi.mock('../window', () => ({
  get mainWindow() {
    return h.mainWindow
  }
}))
vi.mock('./server', () => ({
  get subStoreFrontendPort() {
    return h.port
  }
}))

const allowedUrl = 'http://127.0.0.1:14122/?api=http%3A%2F%2F127.0.0.1%3A38324'
const defaultBounds = { x: 10, y: 20, width: 300, height: 200 }
const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
}

function createFakeWindow(): FakeWindow {
  const webContents = new EventEmitter() as FakeOwnerWebContents
  webContents.destroyed = false
  webContents.isDestroyed = () => webContents.destroyed
  const win = new EventEmitter() as FakeWindow
  win.destroyed = false
  win.isDestroyed = () => win.destroyed
  win.webContents = webContents
  win.contentView = { addChildView: vi.fn(), removeChildView: vi.fn() }
  return win
}

function createdView(index = 0): FakeView {
  const view = h.views[index]
  if (!view) throw new Error(`Missing WebContentsView at index ${index}`)
  return view
}

function enableWindowsAdmin(): void {
  setPlatform('win32')
  h.checkAdminPrivileges.mockResolvedValue(true)
}

function flushMicrotasks(): Promise<void> {
  return (async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve()
  })()
}

beforeEach(() => {
  hideSubStoreView()
  vi.resetAllMocks()
  h.views.length = 0
  h.port = 14122
  h.mainWindow = createFakeWindow()
  h.checkAdminPrivileges.mockResolvedValue(true)
  h.openExternal.mockResolvedValue(undefined)
  h.warn.mockResolvedValue(undefined)
  h.loadURLImpl.mockResolvedValue(undefined)
  setPlatform('linux')
})

afterEach(() => {
  hideSubStoreView()
  if (platformDescriptor) {
    Object.defineProperty(process, 'platform', platformDescriptor)
  }
})

describe('shouldUseSubStoreNativeView', () => {
  it('returns false on non-Windows without checking admin privileges', async () => {
    setPlatform('darwin')

    await expect(shouldUseSubStoreNativeView()).resolves.toBe(false)
    expect(h.checkAdminPrivileges).not.toHaveBeenCalled()
  })

  it('delegates to the admin privilege check on Windows', async () => {
    setPlatform('win32')
    h.checkAdminPrivileges.mockResolvedValueOnce(true).mockResolvedValueOnce(false)

    await expect(shouldUseSubStoreNativeView()).resolves.toBe(true)
    await expect(shouldUseSubStoreNativeView()).resolves.toBe(false)
    expect(h.checkAdminPrivileges).toHaveBeenCalledTimes(2)
  })
})

describe('isAllowedSubStoreUrl', () => {
  it.each([
    'http://127.0.0.1:14122',
    'http://127.0.0.1:14122/',
    'http://127.0.0.1:14122/?api=http://127.0.0.1:38324',
    'http://127.0.0.1:14122/sub/path'
  ])('accepts loopback URL on the frontend port: %s', (url) => {
    expect(isAllowedSubStoreUrl(url)).toBe(true)
  })

  it.each([
    'http://127.0.0.1:14123/',
    'http://localhost:14122/',
    'http://127.0.0.2:14122/',
    'https://127.0.0.1:14122/',
    'ws://127.0.0.1:14122/',
    'http://127.0.0.1.evil.example:14122/',
    'not a url'
  ])('rejects disallowed URL: %s', (url) => {
    expect(isAllowedSubStoreUrl(url)).toBe(false)
  })

  it('rejects when the frontend port is not initialized', () => {
    h.port = 0
    expect(isAllowedSubStoreUrl('http://127.0.0.1:14122/')).toBe(false)
  })
})

describe('normalizeBounds', () => {
  it('clamps and rounds bounds to non-negative integers', () => {
    expect(normalizeBounds({ x: 1.4, y: -2.6, width: 300.5, height: 200.4 })).toEqual({
      x: 1,
      y: 0,
      width: 301,
      height: 200
    })
    expect(normalizeBounds({ x: -5, y: 4.6, width: -10, height: 20 })).toEqual({
      x: 0,
      y: 5,
      width: 0,
      height: 20
    })
  })

  it('returns null for non-finite bounds', () => {
    expect(normalizeBounds({ x: Number.NaN, y: 0, width: 10, height: 10 })).toBeNull()
    expect(normalizeBounds({ x: 0, y: Number.POSITIVE_INFINITY, width: 10, height: 10 })).toBeNull()
  })
})

describe('showSubStoreView', () => {
  it('returns false on non-Windows even when admin privileges are present', async () => {
    setPlatform('linux')
    h.checkAdminPrivileges.mockResolvedValue(true)

    await expect(showSubStoreView(allowedUrl, defaultBounds)).resolves.toBe(false)
    expect(h.checkAdminPrivileges).not.toHaveBeenCalled()
    expect(h.views).toHaveLength(0)
  })

  it('returns false on Windows when not running as administrator', async () => {
    setPlatform('win32')
    h.checkAdminPrivileges.mockResolvedValue(false)

    await expect(showSubStoreView(allowedUrl, defaultBounds)).resolves.toBe(false)
    expect(h.views).toHaveLength(0)
  })

  it('returns false for a disallowed URL', async () => {
    enableWindowsAdmin()

    await expect(
      showSubStoreView('http://127.0.0.1:9999/?api=http://127.0.0.1:38324', defaultBounds)
    ).resolves.toBe(false)
    expect(h.views).toHaveLength(0)
  })

  it('returns false when mainWindow is missing or destroyed', async () => {
    enableWindowsAdmin()
    h.mainWindow = null
    await expect(showSubStoreView(allowedUrl, defaultBounds)).resolves.toBe(false)

    const win = createFakeWindow()
    win.destroyed = true
    h.mainWindow = win
    await expect(showSubStoreView(allowedUrl, defaultBounds)).resolves.toBe(false)
    expect(h.views).toHaveLength(0)
  })

  it('creates a hardened WebContentsView, attaches it, and loads the URL', async () => {
    enableWindowsAdmin()
    const win = createFakeWindow()
    h.mainWindow = win

    await expect(
      showSubStoreView(allowedUrl, { x: 1.4, y: -2.6, width: 300.5, height: 200.4 })
    ).resolves.toBe(true)

    const view = createdView()
    expect(view.options).toEqual({
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        spellcheck: false,
        devTools: true
      }
    })
    const webPreferences = (view.options as { webPreferences: Record<string, unknown> })
      .webPreferences
    expect('preload' in webPreferences).toBe(false)
    expect(win.contentView.addChildView).toHaveBeenCalledWith(view)
    expect(view.setBounds).toHaveBeenCalledWith({ x: 1, y: 0, width: 301, height: 200 })
    expect(view.setVisible).toHaveBeenCalledWith(true)
    expect(view.webContents.loadURL).toHaveBeenCalledWith(allowedUrl)
  })

  it('does not reload the same URL on repeated bounds updates', async () => {
    enableWindowsAdmin()
    await showSubStoreView(allowedUrl, defaultBounds)
    const view = createdView()
    view.setBounds.mockClear()
    view.setVisible.mockClear()

    await expect(
      showSubStoreView(allowedUrl, { x: 30, y: 40, width: 500, height: 250 })
    ).resolves.toBe(true)

    expect(h.views).toHaveLength(1)
    expect(view.setBounds).toHaveBeenCalledWith({ x: 30, y: 40, width: 500, height: 250 })
    expect(view.setVisible).toHaveBeenCalledWith(true)
    expect(view.webContents.loadURL).toHaveBeenCalledTimes(1)

    await showSubStoreView('http://127.0.0.1:14122/?api=other', defaultBounds)
    expect(view.webContents.loadURL).toHaveBeenCalledTimes(2)
    expect(view.webContents.loadURL).toHaveBeenLastCalledWith('http://127.0.0.1:14122/?api=other')
  })

  it('hides the view when bounds are zero-sized', async () => {
    enableWindowsAdmin()
    await showSubStoreView(allowedUrl, defaultBounds)
    const view = createdView()
    view.setBounds.mockClear()
    view.setVisible.mockClear()

    await showSubStoreView(allowedUrl, { x: 0, y: 0, width: 0, height: 100 })

    expect(view.setBounds).not.toHaveBeenCalled()
    expect(view.setVisible).toHaveBeenCalledWith(false)
  })

  it('logs and retries loading after a loadURL failure', async () => {
    enableWindowsAdmin()
    h.loadURLImpl.mockRejectedValueOnce(new Error('load failed'))
    await showSubStoreView(allowedUrl, defaultBounds)
    await flushMicrotasks()

    expect(h.warn).toHaveBeenCalledWith('Failed to load Sub-Store view', expect.any(Error))

    const view = createdView()
    await showSubStoreView(allowedUrl, defaultBounds)
    expect(view.webContents.loadURL).toHaveBeenCalledTimes(2)
  })

  it('opens external http(s) navigations and denies popups', async () => {
    enableWindowsAdmin()
    await showSubStoreView(allowedUrl, defaultBounds)
    const view = createdView()

    const externalPreventDefault = vi.fn()
    view.webContents.emit('will-navigate', {
      preventDefault: externalPreventDefault,
      url: 'https://example.com/docs'
    })
    expect(externalPreventDefault).toHaveBeenCalledTimes(1)
    expect(h.openExternal).toHaveBeenCalledWith('https://example.com/docs')

    const allowedPreventDefault = vi.fn()
    view.webContents.emit('will-navigate', {
      preventDefault: allowedPreventDefault,
      url: allowedUrl
    })
    expect(allowedPreventDefault).not.toHaveBeenCalled()

    h.openExternal.mockClear()
    const blockedPreventDefault = vi.fn()
    view.webContents.emit('will-navigate', {
      preventDefault: blockedPreventDefault,
      url: 'file:///etc/passwd'
    })
    expect(blockedPreventDefault).toHaveBeenCalledTimes(1)
    expect(h.openExternal).not.toHaveBeenCalled()

    const handler = view.webContents.openHandler
    if (!handler) throw new Error('Missing window open handler')
    h.openExternal.mockClear()
    expect(handler({ url: 'https://example.com/popup' })).toEqual({ action: 'deny' })
    expect(h.openExternal).toHaveBeenCalledWith('https://example.com/popup')
    h.openExternal.mockClear()
    expect(handler({ url: 'javascript:alert(1)' })).toEqual({ action: 'deny' })
    expect(h.openExternal).not.toHaveBeenCalled()
  })

  it('cancels an in-flight show when hideSubStoreView is called', async () => {
    enableWindowsAdmin()
    const win = createFakeWindow()
    h.mainWindow = win
    let resolveAdmin: (value: boolean) => void = () => {}
    h.checkAdminPrivileges.mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveAdmin = resolve
      })
    )

    const pending = showSubStoreView(allowedUrl, defaultBounds)
    hideSubStoreView()
    resolveAdmin(true)

    await expect(pending).resolves.toBe(false)
    expect(h.views).toHaveLength(0)
  })

  it('keeps the new view loaded state when an old view loadURL rejects', async () => {
    enableWindowsAdmin()
    const win = createFakeWindow()
    h.mainWindow = win
    let rejectFirstLoad: (error: Error) => void = () => {}
    const firstLoad = new Promise<void>((_resolve, reject) => {
      rejectFirstLoad = reject
    })
    let resolveSecondLoad: () => void = () => {}
    const secondLoad = new Promise<void>((resolve) => {
      resolveSecondLoad = resolve
    })
    h.loadURLImpl.mockReturnValueOnce(firstLoad).mockReturnValueOnce(secondLoad)

    await showSubStoreView(allowedUrl, defaultBounds)
    const firstView = createdView(0)
    expect(firstView.webContents.loadURL).toHaveBeenCalledTimes(1)

    hideSubStoreView()
    await showSubStoreView(allowedUrl, defaultBounds)
    const secondView = createdView(1)
    expect(secondView.webContents.loadURL).toHaveBeenCalledTimes(1)

    rejectFirstLoad(new Error('old view failed'))
    await flushMicrotasks()

    expect(h.warn).not.toHaveBeenCalled()
    expect(secondView.webContents.loadURL).toHaveBeenCalledTimes(1)

    await showSubStoreView(allowedUrl, { x: 20, y: 30, width: 400, height: 250 })
    expect(secondView.webContents.loadURL).toHaveBeenCalledTimes(1)
    expect(secondView.setBounds).toHaveBeenCalledWith({ x: 20, y: 30, width: 400, height: 250 })

    resolveSecondLoad()
    await flushMicrotasks()
  })
})

describe('hideSubStoreView', () => {
  it('removes and closes the view', async () => {
    enableWindowsAdmin()
    const win = createFakeWindow()
    h.mainWindow = win
    await showSubStoreView(allowedUrl, defaultBounds)
    const view = createdView()

    hideSubStoreView()

    expect(win.contentView.removeChildView).toHaveBeenCalledWith(view)
    expect(view.webContents.close).toHaveBeenCalledTimes(1)

    await showSubStoreView(allowedUrl, defaultBounds)
    expect(h.views).toHaveLength(2)
  })

  it('skips removeChildView when the owner window is already destroyed', async () => {
    enableWindowsAdmin()
    const win = createFakeWindow()
    h.mainWindow = win
    await showSubStoreView(allowedUrl, defaultBounds)
    const view = createdView()
    win.destroyed = true

    hideSubStoreView()

    expect(win.contentView.removeChildView).not.toHaveBeenCalled()
    expect(view.webContents.close).toHaveBeenCalledTimes(1)
  })

  it('does not leak the closed listener across repeated show and hide cycles', async () => {
    enableWindowsAdmin()
    const win = createFakeWindow()
    h.mainWindow = win

    for (let i = 0; i < 3; i++) {
      await showSubStoreView(allowedUrl, defaultBounds)
      expect(win.listenerCount('closed')).toBe(1)
      expect(win.webContents.listenerCount('did-navigate')).toBe(1)
      hideSubStoreView()
      expect(win.listenerCount('closed')).toBe(0)
      expect(win.webContents.listenerCount('did-navigate')).toBe(0)
    }
  })
})

describe('view lifecycle', () => {
  it('replaces the view when the owner window changes', async () => {
    enableWindowsAdmin()
    const first = createFakeWindow()
    h.mainWindow = first
    await showSubStoreView(allowedUrl, defaultBounds)
    const firstView = createdView(0)

    const second = createFakeWindow()
    h.mainWindow = second
    await showSubStoreView(allowedUrl, defaultBounds)

    expect(h.views).toHaveLength(2)
    expect(first.contentView.removeChildView).toHaveBeenCalledWith(firstView)
    expect(firstView.webContents.close).toHaveBeenCalledTimes(1)
    expect(second.contentView.addChildView).toHaveBeenCalledWith(createdView(1))

    first.emit('closed')
    expect(createdView(1).webContents.close).not.toHaveBeenCalled()

    second.emit('closed')
    expect(second.contentView.removeChildView).toHaveBeenCalledWith(createdView(1))
    expect(createdView(1).webContents.close).toHaveBeenCalledTimes(1)
  })

  it('destroys the view and logs a warning when the renderer process is gone', async () => {
    enableWindowsAdmin()
    const win = createFakeWindow()
    h.mainWindow = win
    await showSubStoreView(allowedUrl, defaultBounds)
    const view = createdView()

    view.webContents.emit('render-process-gone', {}, { reason: 'crashed' })

    expect(h.warn).toHaveBeenCalledWith('Sub-Store view renderer process gone', {
      reason: 'crashed'
    })
    expect(win.contentView.removeChildView).toHaveBeenCalledWith(view)
    expect(view.webContents.close).toHaveBeenCalledTimes(1)

    await showSubStoreView(allowedUrl, defaultBounds)
    expect(h.views).toHaveLength(2)
  })

  it('destroys the mounted view on owner main-frame did-navigate and reloads URL when shown again', async () => {
    enableWindowsAdmin()
    const win = createFakeWindow()
    h.mainWindow = win
    await expect(showSubStoreView(allowedUrl, defaultBounds)).resolves.toBe(true)
    const firstView = createdView(0)
    expect(firstView.webContents.loadURL).toHaveBeenCalledTimes(1)
    expect(firstView.webContents.loadURL).toHaveBeenCalledWith(allowedUrl)
    expect(win.webContents.listenerCount('did-navigate')).toBe(1)

    win.webContents.emit('did-navigate', {}, 'http://localhost:5173/')

    expect(win.contentView.removeChildView).toHaveBeenCalledWith(firstView)
    expect(firstView.webContents.close).toHaveBeenCalledTimes(1)
    expect(win.listenerCount('closed')).toBe(0)
    expect(win.webContents.listenerCount('did-navigate')).toBe(0)

    await expect(showSubStoreView(allowedUrl, defaultBounds)).resolves.toBe(true)

    expect(h.views).toHaveLength(2)
    const secondView = createdView(1)
    expect(secondView).not.toBe(firstView)
    expect(win.contentView.addChildView).toHaveBeenLastCalledWith(secondView)
    expect(secondView.webContents.loadURL).toHaveBeenCalledTimes(1)
    expect(secondView.webContents.loadURL).toHaveBeenCalledWith(allowedUrl)
  })
})
