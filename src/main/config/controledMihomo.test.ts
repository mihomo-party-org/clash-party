import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parse, stringify } from '../utils/yaml'

let testDir = ''

const mocks = vi.hoisted(() => ({
  generateProfile: vi.fn(),
  patchMihomoConfig: vi.fn(),
  startMihomoLogs: vi.fn(),
  patchAppConfig: vi.fn(),
  scheduleRuntimeConfigUpload: vi.fn()
}))

vi.mock('../utils/dirs', () => ({
  controledMihomoConfigPath: () => join(testDir, 'mihomo.yaml')
}))
vi.mock('../utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() })
}))
vi.mock('../core/factory', () => ({ generateProfile: mocks.generateProfile }))
vi.mock('../core/mihomoApi', () => ({
  patchMihomoConfig: mocks.patchMihomoConfig,
  startMihomoLogs: mocks.startMihomoLogs
}))
vi.mock('../resolve/gistApi', () => ({
  scheduleRuntimeConfigUpload: mocks.scheduleRuntimeConfigUpload
}))
vi.mock('./app', () => ({
  getAppConfig: () => Promise.resolve({ controlDns: true, controlSniff: true }),
  patchAppConfig: mocks.patchAppConfig
}))
// A local profile is the active one: mode switches must still go through mihomo.yaml.
vi.mock('./profile', () => {
  const local = { id: 'local-profile', type: 'local', name: 'Local' }
  return {
    getProfileConfig: () => Promise.resolve({ current: local.id, items: [local] }),
    getProfileItem: (id?: string) => Promise.resolve(id === local.id ? local : undefined)
  }
})

async function loadModule(): Promise<typeof import('./controledMihomo')> {
  vi.resetModules()
  return import('./controledMihomo')
}

function readPersistedConfig(): Partial<IMihomoConfig> {
  return parse(readFileSync(join(testDir, 'mihomo.yaml'), 'utf8')) as Partial<IMihomoConfig>
}

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), 'clash-party-controled-mihomo-'))
  writeFileSync(join(testDir, 'mihomo.yaml'), stringify({ mode: 'rule', 'allow-lan': false }))
  vi.clearAllMocks()
})

afterEach(() => {
  rmSync(testDir, { recursive: true, force: true })
})

describe('patchControledMihomoConfig with an active local profile', () => {
  // https://github.com/mihomo-party-org/clash-party/issues/2311
  it.each<Partial<IMihomoConfig>>([
    { mode: 'global' },
    { mode: 'direct' },
    { 'allow-lan': true },
    { 'mixed-port': 7999 }
  ])('keeps %o instead of snapping back to the previous value', async (patch) => {
    const { getControledMihomoConfig, patchControledMihomoConfig } = await loadModule()
    await getControledMihomoConfig(true)

    await patchControledMihomoConfig(patch)

    expect(await getControledMihomoConfig()).toMatchObject(patch)
    expect(readPersistedConfig()).toMatchObject(patch)
    expect(mocks.generateProfile).toHaveBeenCalledWith(expect.objectContaining(patch))
    expect(mocks.patchMihomoConfig).toHaveBeenCalledWith(patch)

    // The value must survive a cold read, e.g. after the app restarts.
    const reloaded = await loadModule()
    expect(await reloaded.getControledMihomoConfig(true)).toMatchObject(patch)
  })
})
