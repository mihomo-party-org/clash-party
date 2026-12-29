import { randomUUID } from 'node:crypto'
import type { BrowserWindow } from 'electron'
import { createWindow, mainWindow, showMainWindow } from '../window'

const CHANNEL = 'uiPrompt'
const DEFAULT_TIMEOUT_MS = 60_000
const pending = new Map<
  string,
  { kind: IUiPromptPayload['kind']; settle: (value: UiPromptResponse) => void }
>()
const cancelValue = (kind: IUiPromptPayload['kind']): false | null =>
  kind === 'confirm' ? false : null
const unavailable = (): Error => new Error('Main window is not available for UI prompt')
const usable = (win: BrowserWindow): boolean => !win.isDestroyed() && !win.webContents.isDestroyed()

export function submitUiPrompt(requestId: string, value: UiPromptResponse): boolean {
  if (typeof requestId !== 'string') return false
  const entry = pending.get(requestId)
  if (!entry) return false
  const valid =
    entry.kind === 'confirm'
      ? typeof value === 'boolean'
      : value === null || typeof value === 'string'
  if (!valid) return false
  pending.delete(requestId)
  entry.settle(value)
  return true
}

function waitForWindowLoad(win: BrowserWindow): Promise<void> {
  if (!win.webContents.isLoading()) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const done = (error?: Error): void => {
      win.webContents.off('did-finish-load', onLoad)
      win.webContents.off('did-fail-load', onGone)
      win.off('closed', onGone)
      if (!win.webContents.isDestroyed()) win.webContents.off('render-process-gone', onGone)
      if (error) reject(error)
      else resolve()
    }
    const onLoad = (): void => done()
    const onGone = (): void => done(unavailable())
    win.webContents.once('did-finish-load', onLoad)
    win.webContents.once('did-fail-load', onGone)
    win.once('closed', onGone)
    win.webContents.once('render-process-gone', onGone)
  })
}

export async function requestUiPrompt(
  prompt: IUiPromptPayload,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<UiPromptResponse> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, signal } = options
  if (signal?.aborted) return cancelValue(prompt.kind)
  showMainWindow()
  await createWindow()
  const win = mainWindow
  if (!win || !usable(win)) throw unavailable()
  await waitForWindowLoad(win)
  if (signal?.aborted) return cancelValue(prompt.kind)
  if (!usable(win)) throw unavailable()
  const requestId = randomUUID()
  return await new Promise<UiPromptResponse>((resolve, reject) => {
    const finish = (value: UiPromptResponse, error?: Error, notify = false): void => {
      pending.delete(requestId)
      clearTimeout(timer)
      win.off('closed', onGone)
      if (!win.isDestroyed()) win.webContents.off('render-process-gone', onGone)
      signal?.removeEventListener('abort', onAbort)
      if (notify && usable(win)) win.webContents.send(CHANNEL, { requestId, cancelled: true })
      if (error) reject(error)
      else resolve(value)
    }
    const onGone = (): void => finish(cancelValue(prompt.kind))
    const onAbort = (): void => finish(cancelValue(prompt.kind), undefined, true)
    const timer = setTimeout(() => finish(cancelValue(prompt.kind), undefined, true), timeoutMs)
    pending.set(requestId, { kind: prompt.kind, settle: finish })
    win.once('closed', onGone)
    win.webContents.once('render-process-gone', onGone)
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      win.webContents.send(CHANNEL, { requestId, ...prompt })
    } catch (error) {
      finish(cancelValue(prompt.kind), error instanceof Error ? error : new Error(String(error)))
    }
  })
}
