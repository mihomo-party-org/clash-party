import { shell, WebContentsView, type BrowserWindow } from 'electron'
import { checkAdminPrivileges } from '../core/admin'
import { createLogger } from '../utils/logger'
import { isHttpUrl } from '../utils/url'
import { mainWindow } from '../window'
import { subStoreFrontendPort } from './server'

const subStoreViewLogger = createLogger('SubStoreView')

export type SubStoreViewBounds = {
  x: number
  y: number
  width: number
  height: number
}

let view: WebContentsView | null = null
let viewOwnerWindow: BrowserWindow | null = null
let ownerClosedListener: (() => void) | null = null
let ownerMainNavigateListener: (() => void) | null = null
let loadedUrl = ''
let viewGeneration = 0

export async function shouldUseSubStoreNativeView(): Promise<boolean> {
  if (process.platform !== 'win32') return false
  return await checkAdminPrivileges()
}

export function isAllowedSubStoreUrl(rawUrl: string): boolean {
  if (!(subStoreFrontendPort > 0)) return false
  try {
    const url = new URL(rawUrl)
    return (
      url.protocol === 'http:' &&
      url.hostname === '127.0.0.1' &&
      Number(url.port) === subStoreFrontendPort
    )
  } catch {
    return false
  }
}

export function normalizeBounds(bounds: SubStoreViewBounds): SubStoreViewBounds | null {
  const { x, y, width, height } = bounds
  if (![x, y, width, height].every(Number.isFinite)) return null
  return {
    x: Math.max(0, Math.round(x)),
    y: Math.max(0, Math.round(y)),
    width: Math.max(0, Math.round(width)),
    height: Math.max(0, Math.round(height))
  }
}

function destroySubStoreView(): void {
  const currentView = view
  const owner = viewOwnerWindow
  const closedListener = ownerClosedListener
  const mainNavigateListener = ownerMainNavigateListener
  view = null
  viewOwnerWindow = null
  ownerClosedListener = null
  ownerMainNavigateListener = null
  loadedUrl = ''

  if (owner && !owner.isDestroyed()) {
    if (closedListener) {
      owner.removeListener('closed', closedListener)
    }
    if (mainNavigateListener && owner.webContents && !owner.webContents.isDestroyed?.()) {
      owner.webContents.removeListener('did-navigate', mainNavigateListener)
    }
  }
  if (!currentView) return

  if (owner && !owner.isDestroyed()) {
    owner.contentView.removeChildView(currentView)
  }
  if (!currentView.webContents.isDestroyed()) {
    currentView.webContents.close()
  }
}

function createSubStoreView(owner: BrowserWindow): WebContentsView {
  const newView = new WebContentsView({
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      devTools: true
    }
  })
  view = newView
  viewOwnerWindow = owner
  loadedUrl = ''
  owner.contentView.addChildView(newView)

  const onOwnerClosed = (): void => {
    if (viewOwnerWindow === owner) {
      destroySubStoreView()
    }
  }
  const onOwnerMainNavigate = (): void => {
    if (viewOwnerWindow === owner) {
      destroySubStoreView()
    }
  }
  ownerClosedListener = onOwnerClosed
  ownerMainNavigateListener = onOwnerMainNavigate
  owner.once('closed', onOwnerClosed)
  owner.webContents?.on('did-navigate', onOwnerMainNavigate)

  newView.webContents.on('will-navigate', (event) => {
    if (view !== newView) return
    const targetUrl = event.url
    if (isAllowedSubStoreUrl(targetUrl)) return
    event.preventDefault()
    if (isHttpUrl(targetUrl)) {
      void shell.openExternal(targetUrl)
    }
  })

  newView.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    if (isHttpUrl(targetUrl)) {
      void shell.openExternal(targetUrl)
    }
    return { action: 'deny' }
  })

  newView.webContents.on('render-process-gone', (_event, details) => {
    void subStoreViewLogger.warn('Sub-Store view renderer process gone', details)
    if (view === newView) {
      destroySubStoreView()
    }
  })

  return newView
}

export async function showSubStoreView(url: string, bounds: SubStoreViewBounds): Promise<boolean> {
  const generation = ++viewGeneration
  const supported = await shouldUseSubStoreNativeView()
  if (!supported || generation !== viewGeneration) return false
  if (!isAllowedSubStoreUrl(url)) return false
  if (!mainWindow || mainWindow.isDestroyed()) return false

  const owner = mainWindow
  if (view && viewOwnerWindow !== owner) {
    destroySubStoreView()
  }
  const currentView = view ?? createSubStoreView(owner)
  const rect = normalizeBounds(bounds)
  if (rect && rect.width > 0 && rect.height > 0) {
    currentView.setBounds(rect)
    currentView.setVisible(true)
  } else {
    currentView.setVisible(false)
  }

  if (loadedUrl !== url) {
    loadedUrl = url
    void (async () => {
      try {
        await currentView.webContents.loadURL(url)
      } catch (error) {
        if (view !== currentView) return
        if (loadedUrl === url) loadedUrl = ''
        await subStoreViewLogger.warn('Failed to load Sub-Store view', error)
      }
    })()
  }

  return true
}

export function hideSubStoreView(): void {
  viewGeneration++
  destroySubStoreView()
}
