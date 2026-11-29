import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  online: true,
  ifaces: vi.fn(),
  getControledMihomoConfig: vi.fn(),
  restartCore: vi.fn(),
  mihomoHotReloadConfig: vi.fn(),
  patchMihomoConfig: vi.fn()
}))

vi.mock('os', () => ({ default: { networkInterfaces: h.ifaces }, networkInterfaces: h.ifaces }))
vi.mock('electron', () => ({ net: { isOnline: () => h.online }, powerMonitor: { on: vi.fn() } }))
vi.mock('../config', () => ({
  getAppConfig: vi.fn().mockResolvedValue({ sysProxy: { enable: false } }),
  getControledMihomoConfig: h.getControledMihomoConfig
}))
vi.mock('../core/manager', () => ({ hasCoreProcess: () => true, restartCore: h.restartCore }))
vi.mock('../core/mihomoApi', () => ({
  mihomoHotReloadConfig: h.mihomoHotReloadConfig,
  mihomoVersion: vi.fn().mockResolvedValue({ version: '1.0.0' }),
  patchMihomoConfig: h.patchMihomoConfig
}))
vi.mock('../utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() })
}))
vi.mock('./sysproxy', () => ({ triggerSysProxy: vi.fn() }))

const originalPlatform = process.platform
const setPlatform = (platform: NodeJS.Platform): void => {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
}

beforeEach(() => {
  vi.useFakeTimers()
  h.online = true
  h.ifaces.mockReset().mockReturnValue({})
  h.getControledMihomoConfig.mockReset().mockResolvedValue({ tun: { enable: false } })
  h.restartCore.mockReset().mockResolvedValue(undefined)
  h.mihomoHotReloadConfig.mockReset().mockResolvedValue(undefined)
  h.patchMihomoConfig.mockReset().mockResolvedValue(undefined)
})

afterEach(() => {
  setPlatform(originalPlatform)
  vi.useRealTimers()
})

describe('recoverAfterResume', () => {
  it('skips recovery when network remains offline after 30s wait', async () => {
    h.online = false
    const { recoverAfterResume } = await import('./resume')
    const done = recoverAfterResume()
    await vi.advanceTimersByTimeAsync(34000)
    await done

    expect(h.patchMihomoConfig).not.toHaveBeenCalled()
    expect(h.mihomoHotReloadConfig).not.toHaveBeenCalled()
    expect(h.restartCore).not.toHaveBeenCalled()
  })

  it('recreates TUN after 1500ms delay when macOS only has IPv6-only utun0', async () => {
    setPlatform('darwin')
    h.ifaces.mockReturnValue({ utun0: [{ family: 'IPv6', address: 'fe80::1' }] })
    h.getControledMihomoConfig.mockResolvedValue({ tun: { enable: true, device: 'utun1500' } })
    const { recoverAfterResume } = await import('./resume')

    const done = recoverAfterResume()
    await vi.advanceTimersByTimeAsync(3000)
    expect(h.patchMihomoConfig).toHaveBeenCalledWith({ tun: { enable: false } })
    await vi.advanceTimersByTimeAsync(1499)
    expect(h.mihomoHotReloadConfig).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await done
    expect(h.mihomoHotReloadConfig).toHaveBeenCalledTimes(1)
  })

  it('treats macOS dynamic utun4 carrying expected IPv4 as present and hot-reloads directly', async () => {
    setPlatform('darwin')
    h.ifaces.mockReturnValue({
      utun0: [{ family: 'IPv6', address: 'fe80::1' }],
      utun4: [{ family: 'IPv4', address: '172.19.0.1' }]
    })
    h.getControledMihomoConfig.mockResolvedValue({
      tun: { enable: true, device: 'utun1500', 'inet4-address': ['172.19.0.1/30'] }
    })
    const { recoverAfterResume } = await import('./resume')

    const done = recoverAfterResume()
    await vi.advanceTimersByTimeAsync(3000)
    await done
    expect(h.patchMihomoConfig).not.toHaveBeenCalled()
    expect(h.mihomoHotReloadConfig).toHaveBeenCalledTimes(1)
  })
})
