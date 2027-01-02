import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SELF_RULE_SOURCE } from '../core/ruleMerge'
import {
  addProfileItem,
  createProfile,
  getProfileConfig,
  getProfileItem,
  removeProfileItem,
  saveProfileStr,
  updateProfileItem
} from './profile'

let testDir = ''

const mocks = vi.hoisted(() => ({
  axiosGet: vi.fn(),
  checkProfileConfig: vi.fn(),
  generateProfile: vi.fn(),
  hotReload: vi.fn(),
  restartCore: vi.fn(),
  removeLocalSource: vi.fn()
}))

vi.mock('electron', () => ({ app: { getVersion: () => '2.0.0' } }))
vi.mock('i18next', () => ({ default: { t: (key: string) => key } }))
vi.mock('axios', () => ({ default: { get: mocks.axiosGet, head: vi.fn() } }))
vi.mock('../utils/age', () => ({ decryptAgeContent: async (c: string) => c }))
vi.mock('../utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))
vi.mock('../core/profileUpdater', () => ({
  addProfileUpdater: vi.fn(),
  removeProfileUpdater: vi.fn()
}))
vi.mock('../core/mihomoApi', () => ({
  mihomoCloseAllConnections: vi.fn(),
  mihomoHotReloadConfig: mocks.hotReload
}))
vi.mock('../core/manager', () => ({
  checkProfileConfig: mocks.checkProfileConfig,
  restartCore: mocks.restartCore
}))
vi.mock('../core/factory', () => ({
  generateProfile: mocks.generateProfile,
  globalOverrideIdsNow: async () => []
}))
vi.mock('../local/service', () => ({
  removeLocalSource: mocks.removeLocalSource,
  configureLocalSource: vi.fn(),
  withLocalProfileRemoval: (_id: string, fn: () => Promise<unknown>) => fn()
}))
vi.mock('./app', () => ({ getAppConfig: async () => ({ core: 'mihomo' }) }))
vi.mock('./controledMihomo', () => ({
  getControledMihomoConfig: async () => ({ 'mixed-port': 7890 })
}))
vi.mock('./plugin', () => ({ getPluginItem: vi.fn(), pluginSchedule: () => ({}) }))
vi.mock('../utils/dirs', () => ({
  mihomoCorePath: () => join(testDir, 'mihomo'),
  mihomoProfileWorkDir: (id: string) => join(testDir, 'work', id),
  mihomoWorkDir: () => join(testDir, 'work'),
  profileConfigPath: () => join(testDir, 'profile.yaml'),
  profilePath: (id: string) => join(testDir, 'profiles', `${id}.yaml`),
  overrideConfigPath: () => join(testDir, 'override.yaml'),
  overridePath: (id: string, ext: string) => join(testDir, 'override', `${id}.${ext}`)
}))

const mainContent = [
  'proxies:',
  '  - { name: n1, type: socks5, server: 127.0.0.1, port: 1080 }',
  'proxy-groups:',
  '  - { name: PROXY, type: select, proxies: [n1] }',
  'rules:',
  '  - MATCH,PROXY',
  ''
].join('\n')

const sourceContent = ['rules:', '  - DOMAIN-SUFFIX,ok.test,PROXY', ''].join('\n')

beforeEach(async () => {
  testDir = mkdtempSync(join(tmpdir(), 'profile-rule-sources-'))
  mkdirSync(join(testDir, 'profiles'), { recursive: true })
  writeFileSync(
    join(testDir, 'profile.yaml'),
    [
      'current: main',
      'items:',
      '  - id: main',
      '    name: Main',
      '    type: remote',
      '    url: https://example.test/main.yaml',
      '    ruleSources:',
      '      - src1',
      '      - main',
      '  - id: src1',
      '    name: Source 1',
      '    type: remote',
      '    url: https://example.test/src1.yaml',
      ''
    ].join('\n')
  )
  writeFileSync(join(testDir, 'profiles', 'main.yaml'), mainContent)
  writeFileSync(join(testDir, 'profiles', 'src1.yaml'), sourceContent)
  vi.clearAllMocks()
  mocks.checkProfileConfig.mockResolvedValue(undefined)
  mocks.generateProfile.mockResolvedValue(undefined)
  mocks.hotReload.mockResolvedValue(undefined)
  await getProfileConfig(true)
})

afterEach(() => {
  rmSync(testDir, { recursive: true, force: true })
})

describe('profile ruleSources integration', () => {
  it('rejects ruleSource content updates that fail consumer merged validation before writing disk or stopping core', async () => {
    // First check (source alone) passes; second check (consumer main merged with candidate source) fails
    mocks.checkProfileConfig
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('proxy [MISSING_IN_MAIN] not found'))

    const brokenSource = ['rules:', '  - DOMAIN-SUFFIX,bad.test,MISSING_IN_MAIN', ''].join('\n')
    await expect(saveProfileStr('src1', brokenSource)).rejects.toThrow(
      'proxy [MISSING_IN_MAIN] not found'
    )

    expect(readFileSync(join(testDir, 'profiles', 'src1.yaml'), 'utf8')).toBe(sourceContent)
    expect(mocks.hotReload).not.toHaveBeenCalled()
    expect(mocks.restartCore).not.toHaveBeenCalled()
    expect(mocks.generateProfile).toHaveBeenCalledTimes(2)
    expect(mocks.generateProfile.mock.calls[1][1]).toMatchObject({
      profileId: 'main',
      candidateSourceProfiles: {
        src1: { rules: ['DOMAIN-SUFFIX,bad.test,MISSING_IN_MAIN'] }
      }
    })
  })

  it('hot-reloads current profile automatically when a referenced ruleSource updates cleanly', async () => {
    const updatedSource = ['rules:', '  - DOMAIN-SUFFIX,v2.test,PROXY', ''].join('\n')
    await saveProfileStr('src1', updatedSource)

    expect(readFileSync(join(testDir, 'profiles', 'src1.yaml'), 'utf8')).toBe(updatedSource)
    expect(mocks.hotReload).toHaveBeenCalledOnce()
  })

  it('validates merged ruleSources in updateProfileItem before executing unbind side effects', async () => {
    const itemWithNodeSource: IProfileItem = {
      id: 'main',
      name: 'Main',
      type: 'remote',
      url: 'https://example.test/main.yaml',
      nodeSource: {
        localProfileId: 'local',
        name: 'Main',
        mode: 'http',
        prefix: ''
      },
      ruleSources: ['src1', 'main']
    }
    await updateProfileItem(itemWithNodeSource)
    vi.clearAllMocks()

    mocks.checkProfileConfig.mockRejectedValueOnce(new Error('invalid merged rules'))
    await expect(
      updateProfileItem(
        {
          ...itemWithNodeSource,
          ruleSources: ['src1']
        },
        null
      )
    ).rejects.toThrow('invalid merged rules')

    expect(mocks.removeLocalSource).not.toHaveBeenCalled()
    expect((await getProfileItem('main'))?.ruleSources).toEqual(['src1', 'main'])
  })

  it('resolves SELF_RULE_SOURCE placeholder to generated ID on new profile import', async () => {
    const created = await createProfile({
      type: 'local',
      name: 'Imported Local',
      file: mainContent,
      ruleSources: ['src1', SELF_RULE_SOURCE]
    })

    expect(created.id).toBeTruthy()
    expect(created.ruleSources).toEqual(['src1', created.id])
  })

  it('cleans up ruleSources and reloads current profile when a referenced source is deleted, and preserves undefined during concurrent refresh', async () => {
    await removeProfileItem('src1')
    const afterRemove = await getProfileItem('main')
    // [src1, main] -> after deleting src1 only [main] remained -> cleaned to undefined
    expect(afterRemove?.ruleSources).toBeUndefined()
    expect(mocks.hotReload).toHaveBeenCalledOnce()

    // Re-add ruleSources, then clear to undefined during an in-flight remote refresh
    writeFileSync(join(testDir, 'profiles', 's2.yaml'), sourceContent)
    await addProfileItem({
      id: 's2',
      name: 'S2',
      type: 'local',
      file: sourceContent
    })
    const mainBefore = (await getProfileItem('main')) as IProfileItem
    await updateProfileItem({ ...mainBefore, ruleSources: ['s2', 'main'] })

    mocks.axiosGet.mockImplementationOnce(async () => {
      const latest = (await getProfileItem('main')) as IProfileItem
      await updateProfileItem({ ...latest, ruleSources: undefined })
      return {
        status: 200,
        data: mainContent,
        headers: { 'content-type': 'text/yaml' }
      }
    })

    await addProfileItem({ id: 'main' })
    expect((await getProfileItem('main'))?.ruleSources).toBeUndefined()
  })
})
