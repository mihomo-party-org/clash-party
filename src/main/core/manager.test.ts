import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  events: [] as string[],
  online: true,
  uploadRuntimeConfigIfChanged: vi.fn(),
  patchMihomoConfig: vi.fn(),
  mihomoHotReloadConfig: vi.fn(),
  getControledMihomoConfig: vi.fn(),
  patchControledMihomoConfig: vi.fn(),
  showMessageBox: vi.fn(),
  emit: vi.fn(),
  warn: vi.fn()
}))

vi.mock('chokidar', () => ({ default: {} }))
vi.mock('electron', () => ({
  app: {},
  dialog: { showMessageBox: h.showMessageBox },
  ipcMain: { emit: h.emit },
  net: { isOnline: () => h.online }
}))
vi.mock('../window', () => ({
  mainWindow: { webContents: { send: (channel: string) => h.events.push(channel) } }
}))
vi.mock('../config', () => ({
  getControledMihomoConfig: h.getControledMihomoConfig,
  patchControledMihomoConfig: h.patchControledMihomoConfig
}))
vi.mock('../utils/dirs', () => ({}))
vi.mock('../resolve/gistApi', () => ({
  uploadRuntimeConfigIfChanged: h.uploadRuntimeConfigIfChanged
}))
vi.mock('../resolve/trafficMonitor', () => ({}))
vi.mock('../sys/sysproxy', () => ({}))
vi.mock('../utils/init', () => ({}))
vi.mock('../utils/age', () => ({}))
vi.mock('../../shared/i18n', () => ({ default: { t: (key: string) => key } }))
vi.mock('../utils/logger', () => ({
  managerLogger: { info: vi.fn(), warn: h.warn, error: vi.fn() }
}))
vi.mock('../utils/logFile', () => ({}))
vi.mock('../utils/notification', () => ({}))
vi.mock('./mihomoApi', () => ({
  patchMihomoConfig: h.patchMihomoConfig,
  mihomoHotReloadConfig: h.mihomoHotReloadConfig
}))
vi.mock('./factory', () => ({}))
vi.mock('./dnsOverrideGuard', () => ({}))
vi.mock('./smartModel', () => ({}))
vi.mock('./permissions', () => ({ setStopCoreBeforeAdminRestart: vi.fn() }))
vi.mock('./process', () => ({}))
vi.mock('./dns', () => ({}))
vi.mock('./tailscale-auth', () => ({}))

beforeEach(() => {
  vi.useRealTimers()
  vi.resetModules()
  h.events.length = 0
  h.online = true
  h.warn.mockReset()
  h.emit.mockReset()
  h.showMessageBox.mockReset().mockResolvedValue({ response: 0 })
  h.getControledMihomoConfig.mockReset().mockResolvedValue({ tun: { enable: true } })
  h.patchControledMihomoConfig.mockReset().mockResolvedValue(undefined)
  h.mihomoHotReloadConfig.mockReset().mockResolvedValue(undefined)
  h.uploadRuntimeConfigIfChanged.mockReset().mockResolvedValue(undefined)
  h.patchMihomoConfig.mockReset().mockImplementation(async () => {
    h.events.push('log level restored')
  })
})

afterEach(() => vi.useRealTimers())

describe('completeCoreStartup', () => {
  it('refreshes the proxy groups without waiting for the Gist upload', async () => {
    let finishUpload = (): void => {}
    h.uploadRuntimeConfigIfChanged.mockReturnValue(
      new Promise<void>((resolve) => {
        finishUpload = () => {
          h.events.push('gist uploaded')
          resolve()
        }
      })
    )
    const { completeCoreStartup } = await import('./manager')

    const done = completeCoreStartup('warning')
    // The upload needs two GitHub requests through the proxy and can take seconds.
    await vi.waitFor(() => expect(h.events).toContain('rulesUpdated'))

    expect(h.events).toEqual(['log level restored', 'groupsUpdated', 'rulesUpdated'])
    expect(h.patchMihomoConfig).toHaveBeenCalledWith({ 'log-level': 'warning' })

    finishUpload()
    await done
    expect(h.events.at(-1)).toBe('gist uploaded')
  })

  it('still refreshes the proxy groups when the Gist upload fails', async () => {
    h.uploadRuntimeConfigIfChanged.mockRejectedValue(new Error('github unreachable'))
    const { completeCoreStartup } = await import('./manager')

    await expect(completeCoreStartup('info')).resolves.toBeUndefined()

    expect(h.events).toEqual(['log level restored', 'groupsUpdated', 'rulesUpdated'])
    expect(h.warn).toHaveBeenCalledWith(
      'Failed to sync runtime config to Gist',
      expect.objectContaining({ message: 'github unreachable' })
    )
  })

  it('refreshes the proxy groups even when the log level cannot be restored', async () => {
    h.patchMihomoConfig.mockRejectedValue(new Error('core not ready'))
    const { completeCoreStartup } = await import('./manager')

    await expect(completeCoreStartup('info')).rejects.toThrow('core not ready')

    expect(h.events).toEqual(['groupsUpdated', 'rulesUpdated'])
  })
})

describe('createTunErrorHandler', () => {
  it('disables TUN, updates UI/tray, and shows dialog on permission error without reloading', async () => {
    vi.useFakeTimers()
    const { createTunErrorHandler } = await import('./manager')
    await createTunErrorHandler(() => true).handle('Start TUN listening error: Access is denied.')
    await vi.advanceTimersByTimeAsync(5000)

    expect(h.patchControledMihomoConfig).toHaveBeenCalledWith({ tun: { enable: false } })
    expect(h.events).toEqual(['controledMihomoConfigUpdated'])
    expect(h.emit).toHaveBeenCalledWith('updateTrayMenu')
    expect(h.showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({ detail: 'Start TUN listening error: Access is denied.' })
    )
    expect(h.mihomoHotReloadConfig).not.toHaveBeenCalled()
  })

  it('waits during brief Wi-Fi offline, recovers online, and stops after offline timeout', async () => {
    vi.useFakeTimers()
    const { createTunErrorHandler } = await import('./manager')
    const handler = createTunErrorHandler(() => true)

    h.online = false
    await handler.handle('Start TUN listening error: no such network interface')
    await vi.advanceTimersByTimeAsync(4000)
    expect(h.mihomoHotReloadConfig).not.toHaveBeenCalled()

    h.online = true
    await vi.advanceTimersByTimeAsync(2000)
    expect(h.mihomoHotReloadConfig).toHaveBeenCalledTimes(1)
    expect(h.patchControledMihomoConfig).not.toHaveBeenCalled()

    h.mihomoHotReloadConfig.mockClear()
    h.online = false
    await createTunErrorHandler(() => true).handle('Start TUN listening error: network is down')
    await vi.advanceTimersByTimeAsync(15000)
    h.online = true
    await vi.advanceTimersByTimeAsync(4000)
    expect(h.mihomoHotReloadConfig).not.toHaveBeenCalled()
    expect(h.patchControledMihomoConfig).not.toHaveBeenCalled()
  })

  it('reloads once after 2000ms for transient error unless TUN disabled or disposed', async () => {
    vi.useFakeTimers()
    const { createTunErrorHandler } = await import('./manager')

    await createTunErrorHandler(() => true).handle('Start TUN listening error: device busy')
    await vi.advanceTimersByTimeAsync(1999)
    expect(h.mihomoHotReloadConfig).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(h.mihomoHotReloadConfig).toHaveBeenCalledTimes(1)
    expect(h.patchControledMihomoConfig).not.toHaveBeenCalled()

    h.mihomoHotReloadConfig.mockClear()
    h.getControledMihomoConfig.mockResolvedValueOnce({ tun: { enable: false } })
    await createTunErrorHandler(() => true).handle('Start TUN listening error: device busy')
    await vi.advanceTimersByTimeAsync(2000)
    expect(h.mihomoHotReloadConfig).not.toHaveBeenCalled()

    const disposed = createTunErrorHandler(() => true)
    await disposed.handle('Start TUN listening error: device busy')
    disposed.dispose()
    await vi.advanceTimersByTimeAsync(5000)
    expect(h.mihomoHotReloadConfig).not.toHaveBeenCalled()
  })

  it('disables TUN and notifies on persistent conflict after online reload (#2127)', async () => {
    vi.useFakeTimers()
    const { createTunErrorHandler } = await import('./manager')
    const handler = createTunErrorHandler(() => true)

    await handler.handle('Start TUN listening error: address already in use')
    await vi.advanceTimersByTimeAsync(2000)
    expect(h.mihomoHotReloadConfig).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(200)
    await handler.handle('Start TUN listening error: address already in use')
    expect(h.patchControledMihomoConfig).toHaveBeenCalledWith({ tun: { enable: false } })
    expect(h.showMessageBox).toHaveBeenCalledTimes(1)

    await handler.handle('Start TUN listening error: address already in use')
    await vi.advanceTimersByTimeAsync(5000)
    expect(h.mihomoHotReloadConfig).toHaveBeenCalledTimes(1)
    expect(h.showMessageBox).toHaveBeenCalledTimes(1)
  })
})
