import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let testDir = ''

const mocks = vi.hoisted(() => ({
  appConfig: {} as Record<string, unknown>,
  setPublicDNS: vi.fn(),
  recoverDNS: vi.fn(),
  patchMihomoConfig: vi.fn()
}))

vi.mock('../utils/dirs', () => ({
  controledMihomoConfigPath: () => join(testDir, 'mihomo.yaml')
}))
vi.mock('../utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() })
}))
vi.mock('../core/factory', () => ({ generateProfile: vi.fn() }))
vi.mock('../core/mihomoApi', () => ({
  patchMihomoConfig: mocks.patchMihomoConfig,
  startMihomoLogs: vi.fn()
}))
vi.mock('../core/dns', () => ({
  setPublicDNS: mocks.setPublicDNS,
  recoverDNS: mocks.recoverDNS
}))
vi.mock('../resolve/gistApi', () => ({ scheduleRuntimeConfigUpload: vi.fn() }))
vi.mock('./app', () => ({
  getAppConfig: () => Promise.resolve(mocks.appConfig),
  patchAppConfig: vi.fn()
}))

async function loadConfig(tunEnabled: boolean) {
  writeFileSync(
    join(testDir, 'mihomo.yaml'),
    `tun:\n  enable: ${tunEnabled}\ndns:\n  enable: true\n`
  )
  const mod = await import('./controledMihomo')
  await mod.getControledMihomoConfig(true)
  return mod
}

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), 'mihomo-party-controled-test-'))
  vi.clearAllMocks()
  mocks.appConfig = {}
  mocks.setPublicDNS.mockResolvedValue(undefined)
  mocks.recoverDNS.mockResolvedValue(undefined)
  mocks.patchMihomoConfig.mockResolvedValue(undefined)
})

afterEach(() => {
  rmSync(testDir, { recursive: true, force: true })
})

describe('system DNS follows the TUN switch (#2249)', () => {
  it('sets the public DNS when TUN is switched on and restores it when switched off', async () => {
    const { patchControledMihomoConfig } = await loadConfig(false)

    await patchControledMihomoConfig({ tun: { enable: true }, dns: { enable: true } })
    await vi.waitFor(() => expect(mocks.setPublicDNS).toHaveBeenCalledOnce())
    expect(mocks.recoverDNS).not.toHaveBeenCalled()

    await patchControledMihomoConfig({ tun: { enable: false } })
    await vi.waitFor(() => expect(mocks.recoverDNS).toHaveBeenCalledOnce())
    expect(mocks.setPublicDNS).toHaveBeenCalledOnce()
  })

  it('leaves the system DNS alone when the TUN state does not change', async () => {
    const { patchControledMihomoConfig } = await loadConfig(true)

    await patchControledMihomoConfig({ tun: { enable: true }, dns: { enable: true } })
    await patchControledMihomoConfig({ 'log-level': 'debug' })
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(mocks.setPublicDNS).not.toHaveBeenCalled()
    expect(mocks.recoverDNS).not.toHaveBeenCalled()
  })

  it('does not set the public DNS when "auto set system DNS" is off, but still restores it', async () => {
    mocks.appConfig = { autoSetDNS: false }
    const { patchControledMihomoConfig } = await loadConfig(false)

    await patchControledMihomoConfig({ tun: { enable: true } })
    await patchControledMihomoConfig({ tun: { enable: false } })
    await vi.waitFor(() => expect(mocks.recoverDNS).toHaveBeenCalledOnce())
    expect(mocks.setPublicDNS).not.toHaveBeenCalled()
  })

  it('a failed DNS change does not fail the switch and later changes still run in order', async () => {
    const { patchControledMihomoConfig } = await loadConfig(false)
    const order: string[] = []
    mocks.setPublicDNS.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      order.push('set')
      throw new Error('helper unavailable')
    })
    mocks.recoverDNS.mockImplementationOnce(async () => {
      order.push('recover')
    })

    await expect(patchControledMihomoConfig({ tun: { enable: true } })).resolves.toBeUndefined()
    await patchControledMihomoConfig({ tun: { enable: false } })
    await vi.waitFor(() => expect(order).toEqual(['set', 'recover']))
  })
})
