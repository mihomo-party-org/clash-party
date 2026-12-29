import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { requestUiPrompt, submitUiPrompt } from './uiPrompt'

class FakeWebContents extends EventEmitter {
  send = vi.fn()
  isLoading = vi.fn(() => false)
  isDestroyed = vi.fn(() => false)
}
class FakeWindow extends EventEmitter {
  webContents = new FakeWebContents()
  isDestroyed = vi.fn(() => false)
}

const h = vi.hoisted(() => ({
  mainWindow: null as FakeWindow | null,
  createWindow: vi.fn(),
  showMainWindow: vi.fn()
}))
vi.mock('../window', () => ({
  get mainWindow() {
    return h.mainWindow
  },
  createWindow: h.createWindow,
  showMainWindow: h.showMainWindow
}))

const confirmPrompt: IUiPromptPayload = {
  kind: 'confirm',
  title: 'Confirm',
  message: 'Allow this operation?',
  detail: 'detail text'
}
const passwordPrompt: IUiPromptPayload = { kind: 'password', command: 'sudo id' }
const unavailable = 'Main window is not available for UI prompt'
let win: FakeWindow

const sentPrompt = (): IUiPrompt => win.webContents.send.mock.calls.at(-1)?.[1] as IUiPrompt

async function open(
  prompt: IUiPromptPayload,
  count = 1,
  options?: { timeoutMs?: number; signal?: AbortSignal }
) {
  const pending = requestUiPrompt(prompt, options)
  await vi.waitFor(() => expect(win.webContents.send).toHaveBeenCalledTimes(count))
  return { pending, prompt: sentPrompt() }
}

beforeEach(() => {
  vi.clearAllMocks()
  win = new FakeWindow()
  h.mainWindow = win
  h.createWindow.mockResolvedValue(undefined)
})
afterEach(() => vi.useRealTimers())

describe('UI prompt', () => {
  it('resolves confirm decisions', async () => {
    const approved = await open(confirmPrompt)
    expect(approved.prompt).toMatchObject(confirmPrompt)
    expect(submitUiPrompt(approved.prompt.requestId, true)).toBe(true)
    await expect(approved.pending).resolves.toBe(true)
    const denied = await open(confirmPrompt, 2)
    expect(submitUiPrompt(denied.prompt.requestId, false)).toBe(true)
    await expect(denied.pending).resolves.toBe(false)
  })

  it('resolves password submissions', async () => {
    const typed = await open(passwordPrompt)
    expect(typed.prompt).toMatchObject(passwordPrompt)
    expect(submitUiPrompt(typed.prompt.requestId, 's3cr3t')).toBe(true)
    await expect(typed.pending).resolves.toBe('s3cr3t')
    const cancelled = await open(passwordPrompt, 2)
    expect(submitUiPrompt(cancelled.prompt.requestId, null)).toBe(true)
    await expect(cancelled.pending).resolves.toBeNull()
  })

  it('throws when the main window is unavailable', async () => {
    h.mainWindow = null
    await expect(requestUiPrompt(confirmPrompt)).rejects.toThrow(unavailable)
    expect(h.showMainWindow).toHaveBeenCalledTimes(1)
    expect(h.createWindow).toHaveBeenCalledTimes(1)
    h.mainWindow = win
    win.webContents.isDestroyed.mockReturnValue(true)
    await expect(requestUiPrompt(passwordPrompt)).rejects.toThrow(unavailable)
  })

  it('settles without notifying when the window closes or the renderer crashes', async () => {
    const closed = await open(confirmPrompt)
    win.emit('closed')
    await expect(closed.pending).resolves.toBe(false)
    expect(win.webContents.send).toHaveBeenCalledTimes(1)
    const crashed = await open(passwordPrompt, 2)
    win.webContents.emit('render-process-gone')
    await expect(crashed.pending).resolves.toBeNull()
    expect(win.webContents.send).toHaveBeenCalledTimes(2)
  })

  it('cancels on abort and closes the active prompt', async () => {
    await expect(requestUiPrompt(confirmPrompt, { signal: AbortSignal.abort() })).resolves.toBe(
      false
    )
    await expect(
      requestUiPrompt(passwordPrompt, { signal: AbortSignal.abort() })
    ).resolves.toBeNull()
    expect(win.webContents.send).not.toHaveBeenCalled()
    const controller = new AbortController()
    const active = await open(confirmPrompt, 1, { signal: controller.signal })
    controller.abort()
    await expect(active.pending).resolves.toBe(false)
    expect(sentPrompt()).toEqual({ requestId: active.prompt.requestId, cancelled: true })
  })

  it('times out with the default and a custom duration', async () => {
    vi.useFakeTimers()
    const pending = requestUiPrompt(confirmPrompt)
    await vi.advanceTimersByTimeAsync(59_999)
    expect(await Promise.race([pending, Promise.resolve('pending')])).toBe('pending')
    const { requestId } = sentPrompt()
    await vi.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toBe(false)
    expect(sentPrompt()).toEqual({ requestId, cancelled: true })
    const custom = requestUiPrompt(passwordPrompt, { timeoutMs: 500 })
    await vi.advanceTimersByTimeAsync(499)
    expect(await Promise.race([custom, Promise.resolve('pending')])).toBe('pending')
    const customPrompt = sentPrompt()
    await vi.advanceTimersByTimeAsync(1)
    await expect(custom).resolves.toBeNull()
    expect(sentPrompt()).toEqual({ requestId: customPrompt.requestId, cancelled: true })
  })

  it('rejects missing, invalid, cross-kind and duplicate submissions', async () => {
    expect(submitUiPrompt('missing', true)).toBe(false)
    expect(submitUiPrompt(123 as unknown as string, true)).toBe(false)
    const confirm = await open(confirmPrompt)
    expect(submitUiPrompt(confirm.prompt.requestId, 'yes')).toBe(false)
    expect(submitUiPrompt(confirm.prompt.requestId, null)).toBe(false)
    expect(submitUiPrompt(confirm.prompt.requestId, true)).toBe(true)
    expect(submitUiPrompt(confirm.prompt.requestId, true)).toBe(false)
    await expect(confirm.pending).resolves.toBe(true)
    const password = await open(passwordPrompt, 2)
    expect(submitUiPrompt(password.prompt.requestId, true)).toBe(false)
    expect(submitUiPrompt(password.prompt.requestId, false)).toBe(false)
    expect(submitUiPrompt(password.prompt.requestId, 'pw')).toBe(true)
    expect(submitUiPrompt(password.prompt.requestId, null)).toBe(false)
    await expect(password.pending).resolves.toBe('pw')
  })

  it('waits for did-finish-load before sending while the window is loading', async () => {
    win.webContents.isLoading.mockReturnValue(true)
    const pending = requestUiPrompt(confirmPrompt)
    await vi.waitFor(() => expect(win.webContents.listenerCount('did-finish-load')).toBe(1))
    expect(win.webContents.send).not.toHaveBeenCalled()
    win.webContents.emit('did-finish-load')
    await vi.waitFor(() => expect(win.webContents.send).toHaveBeenCalledTimes(1))
    expect(submitUiPrompt(sentPrompt().requestId, true)).toBe(true)
    await expect(pending).resolves.toBe(true)
  })
})
