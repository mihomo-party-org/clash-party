import { beforeEach, describe, expect, it, vi } from 'vitest'
import { safeShowErrorBox, showErrorBoxAsync } from './init'

const h = vi.hoisted(() => ({
  isReady: vi.fn(),
  showErrorBox: vi.fn(),
  showMessageBox: vi.fn()
}))

vi.mock('electron', () => ({
  app: { isReady: h.isReady, getLocale: () => 'en-US' },
  dialog: { showErrorBox: h.showErrorBox, showMessageBox: h.showMessageBox }
}))
vi.mock('../resolve/server', () => ({}))
vi.mock('../sys/sysproxy', () => ({}))
vi.mock('../sys/autoRun', () => ({}))
vi.mock('../config', () => ({}))
vi.mock('../sys/ssid', () => ({}))
vi.mock('../sys/resume', () => ({}))
vi.mock('./dirs', () => ({}))
vi.mock('./logger', () => ({}))
vi.mock('./safeFile', () => ({}))

describe('error boxes (#1339)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.showMessageBox.mockResolvedValue({ response: 0 })
  })

  it('shows a runtime error without blocking the main process', () => {
    h.isReady.mockReturnValue(true)

    showErrorBoxAsync('profiles.error.importFailed', 'clash://install-config?url=x\nboom')

    expect(h.showErrorBox).not.toHaveBeenCalled()
    expect(h.showMessageBox).toHaveBeenCalledWith({
      type: 'error',
      title: 'Subscription import failed',
      message: 'Subscription import failed',
      detail: 'clash://install-config?url=x\nboom'
    })
  })

  it('falls back to the blocking box before the app is ready', () => {
    h.isReady.mockReturnValue(false)

    showErrorBoxAsync('common.error.initFailed', 'boom')

    expect(h.showMessageBox).not.toHaveBeenCalled()
    expect(h.showErrorBox).toHaveBeenCalledWith(expect.any(String), 'boom')
  })

  it('ignores a dialog that fails to open', async () => {
    h.isReady.mockReturnValue(true)
    h.showMessageBox.mockRejectedValue(new Error('no window'))

    expect(() => showErrorBoxAsync('common.error.default', 'boom')).not.toThrow()
    await Promise.resolve()
  })

  it('keeps the blocking box for fatal errors', () => {
    safeShowErrorBox('common.error.initFailed', 'boom')

    expect(h.showErrorBox).toHaveBeenCalledWith(expect.any(String), 'boom')
  })
})
