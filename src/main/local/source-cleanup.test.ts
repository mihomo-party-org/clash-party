import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parse, stringify } from 'yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultLocalDraft } from '../../shared/local-config'
import {
  getProfileConfig,
  getProfileItem,
  removeProfileItem,
  updateProfileConfig,
  updateProfileItem
} from '../config/profile'
import { compileLocalConfig } from './compiler'
import {
  configureLocalSource,
  createLocalNodes,
  exportLocalConfig,
  getLocalConfig,
  getLocalNode,
  removeLocalNode,
  saveLocalNode,
  saveLocalProvider
} from './service'

let testDir = ''

const mocks = vi.hoisted(() => ({
  checkProfileConfig: vi.fn(),
  generateProfile: vi.fn(),
  hotReload: vi.fn(),
  restartCore: vi.fn(),
  send: vi.fn(),
  showSaveDialog: vi.fn()
}))

vi.mock('electron', () => ({
  app: { getVersion: () => '2.0.5', getPath: () => testDir },
  dialog: { showSaveDialog: mocks.showSaveDialog },
  BrowserWindow: {
    getAllWindows: () => [{ webContents: { send: mocks.send } }]
  }
}))
vi.mock('i18next', () => ({ default: { t: (key: string) => key } }))
vi.mock('axios', () => ({ default: { get: vi.fn(), head: vi.fn() } }))
vi.mock('../utils/age', () => ({
  decryptAgeContent: (content: string) => Promise.resolve(content)
}))
vi.mock('../utils/dirs', () => ({
  mihomoCorePath: () => path.join(testDir, 'mihomo'),
  mihomoProfileWorkDir: (id: string) => path.join(testDir, 'work', id),
  mihomoWorkDir: () => path.join(testDir, 'work'),
  profileConfigPath: () => path.join(testDir, 'profile.yaml'),
  profilePath: (id: string) => path.join(testDir, 'profiles', `${id}.yaml`)
}))
vi.mock('../utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() })
}))
vi.mock('../resolve/server', () => ({ subStorePort: 8299 }))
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
vi.mock('../core/profileUpdater', () => ({
  addProfileUpdater: vi.fn(),
  removeProfileUpdater: vi.fn()
}))
vi.mock('../config/app', () => ({
  getAppConfig: async () => ({
    core: 'mihomo',
    yamlMaxAliasCount: 100
  })
}))
vi.mock('../config/controledMihomo', () => ({
  getControledMihomoConfig: async () => ({ 'mixed-port': 7890 })
}))
vi.mock('../config/plugin', () => ({
  getPluginItem: vi.fn(),
  pluginSchedule: () => ({ interval: 1440, autoUpdate: true })
}))

function writeLocalProfileYaml(
  id: string,
  groups: Record<string, unknown>[],
  extra: Record<string, unknown> = {}
): void {
  const draft = defaultLocalDraft()
  draft.modules['proxy-groups'] = stringify(groups)
  if (extra.proxies) draft.modules.proxies = stringify(extra.proxies)
  if (extra.rules) draft.modules.rules = stringify(extra.rules)
  writeFileSync(path.join(testDir, 'profiles', `${id}.yaml`), compileLocalConfig(draft).yaml)
}

beforeEach(async () => {
  testDir = mkdtempSync(path.join(tmpdir(), 'mihomo-party-source-cleanup-'))
  mkdirSync(path.join(testDir, 'profiles'), { recursive: true })
  writeFileSync(
    path.join(testDir, 'profile.yaml'),
    stringify({
      current: 'local',
      items: [{ id: 'local', type: 'local', name: '本地配置' }]
    })
  )
  writeLocalProfileYaml('local', [{ name: 'PROXY', type: 'select', proxies: ['DIRECT'] }])

  vi.clearAllMocks()
  mocks.checkProfileConfig.mockResolvedValue(undefined)
  mocks.generateProfile.mockResolvedValue('local')
  mocks.hotReload.mockResolvedValue(undefined)
  mocks.restartCore.mockResolvedValue(undefined)
  await getProfileConfig(true)
})

afterEach(() => {
  rmSync(testDir, { recursive: true, force: true })
})

describe('built-in Sub-Store sources (#2339)', () => {
  async function addRemote(
    id: string,
    name: string,
    url: string,
    substore: boolean
  ): Promise<void> {
    await updateProfileConfig((config) => {
      config.items.push({ id, type: 'remote', name, url, substore })
      return config
    })
  }

  function writeProxies(id: string, name: string): void {
    writeFileSync(
      path.join(testDir, 'profiles', `${id}.yaml`),
      stringify({ proxies: [{ name, type: 'http', server: '127.0.0.1', port: 8080 }] })
    )
  }

  const readLocal = () => parse(readFileSync(path.join(testDir, 'profiles', 'local.yaml'), 'utf8'))

  it('imports and refreshes a built-in Sub-Store collection as an inline provider with its prefix', async () => {
    await addRemote('substore-sub', 'SubStore', '/download/collection/all2', true)
    writeProxies('substore-sub', 'NodeA')

    await configureLocalSource('substore-sub', {
      mode: 'group',
      prefix: '[SS] ',
      targetGroups: ['PROXY']
    })

    const imported = readLocal()
    expect(imported['proxy-providers'].SubStore).toMatchObject({
      type: 'inline',
      payload: [expect.objectContaining({ name: '[SS] NodeA' })]
    })
    expect(imported['proxy-groups'][0].use).toEqual(['SubStore'])

    writeProxies('substore-sub', 'NodeB')
    const item = await getProfileItem('substore-sub')
    if (!item) throw new Error('Expected substore-sub profile item to exist')
    await configureLocalSource('substore-sub', undefined, item)

    const refreshed = readLocal()
    expect(refreshed['proxy-providers'].SubStore).toMatchObject({
      type: 'inline',
      payload: [expect.objectContaining({ name: '[SS] NodeB' })]
    })
  })

  it('keeps a custom Sub-Store URL as an http provider', async () => {
    await addRemote(
      'custom-substore',
      'CustomSubStore',
      'https://custom.example.test/download/collection/all2?target=ClashMeta',
      false
    )

    await configureLocalSource('custom-substore', { mode: 'group', targetGroups: ['PROXY'] })

    expect(readLocal()['proxy-providers'].CustomSubStore).toMatchObject({
      type: 'http',
      url: 'https://custom.example.test/download/collection/all2?target=ClashMeta'
    })
  })
})

describe('nodeSource cleanup and unbinding', () => {
  it('cleans up http/inline providers and proxy-groups[].use when deleting a nodeSource subscription, including local-to-local without deadlock', async () => {
    await updateProfileConfig((config) => {
      config.items.push(
        { id: 'remote-sub', type: 'remote', name: 'RemoteSub', url: 'https://example.test/sub' },
        { id: 'local-sub', type: 'local', name: 'LocalSub' }
      )
      return config
    })
    writeFileSync(
      path.join(testDir, 'profiles', 'local-sub.yaml'),
      stringify({
        proxies: [{ name: 'LocalNode', type: 'http', server: '127.0.0.1', port: 8080 }]
      })
    )
    writeLocalProfileYaml('local', [{ name: 'PROXY', type: 'select', proxies: [] }])

    await configureLocalSource('remote-sub', {
      mode: 'group',
      providerName: 'RemoteProvider',
      targetGroups: ['PROXY']
    })
    await configureLocalSource('local-sub', {
      mode: 'group',
      providerName: 'LocalProvider',
      targetGroups: ['PROXY']
    })

    // 删除 http provider 绑定订阅：清理 RemoteProvider，保留 LocalProvider
    await removeProfileItem('remote-sub')
    expect(await getProfileItem('remote-sub')).toBeUndefined()
    const afterRemote = parse(readFileSync(path.join(testDir, 'profiles', 'local.yaml'), 'utf8'))
    expect(afterRemote['proxy-providers']).not.toHaveProperty('RemoteProvider')
    expect(afterRemote['proxy-providers']).toHaveProperty('LocalProvider')
    expect(afterRemote['proxy-groups'][0].use).toEqual(['LocalProvider'])

    // 删除 type: 'local' 且作为另一个本地配置 nodeSource 的订阅：不得在 localWriteQueue 上死锁
    await removeProfileItem('local-sub')
    expect(await getProfileItem('local-sub')).toBeUndefined()
    expect(existsSync(path.join(testDir, 'profiles', 'local-sub.yaml'))).toBe(false)
    const afterLocal = parse(readFileSync(path.join(testDir, 'profiles', 'local.yaml'), 'utf8'))
    expect(afterLocal['proxy-providers']).toEqual({})
    expect(afterLocal['proxy-groups'][0].use).toEqual([])
    expect(afterLocal['proxy-groups'][0].proxies).toEqual(['DIRECT'])
  })

  it('keeps the subscription record intact if local cleanup fails during removal (R2-ISS-067)', async () => {
    await updateProfileConfig((config) => {
      config.items.push({
        id: 'remote-sub',
        type: 'remote',
        name: 'RemoteSub',
        url: 'https://example.test/sub'
      })
      return config
    })
    await configureLocalSource('remote-sub', {
      mode: 'group',
      providerName: 'RemoteProvider',
      targetGroups: ['PROXY']
    })
    mocks.checkProfileConfig.mockRejectedValueOnce(new Error('core check failed'))

    await expect(removeProfileItem('remote-sub')).rejects.toThrow('core check failed')
    const kept = await getProfileItem('remote-sub')
    expect(kept?.nodeSource).toMatchObject({ localProfileId: 'local', name: 'RemoteProvider' })
  })

  it('cleans up extracted nodes and references when deleting an extract-mode nodeSource subscription', async () => {
    await updateProfileConfig((config) => {
      config.items.push({ id: 'extract-sub', type: 'local', name: 'ExtractSub' })
      return config
    })
    writeFileSync(
      path.join(testDir, 'profiles', 'extract-sub.yaml'),
      stringify({
        proxies: [{ name: 'NodeA', type: 'http', server: '127.0.0.1', port: 8081 }]
      })
    )
    writeLocalProfileYaml('local', [{ name: 'PROXY', type: 'select', proxies: ['ManualNode'] }], {
      proxies: [{ name: 'ManualNode', type: 'http', server: '127.0.0.1', port: 8080 }],
      rules: ['DOMAIN,a.example,[Sub] NodeA', 'MATCH,PROXY']
    })

    await configureLocalSource('extract-sub', {
      mode: 'nodes',
      prefix: '[Sub] ',
      targetGroups: ['PROXY']
    })
    // 把 PROXY 改为只引用提取节点以验证空组回退 DIRECT
    const before = parse(readFileSync(path.join(testDir, 'profiles', 'local.yaml'), 'utf8'))
    before['proxy-groups'][0].proxies = ['[Sub] NodeA']
    writeFileSync(path.join(testDir, 'profiles', 'local.yaml'), stringify(before))

    await removeProfileItem('extract-sub')

    expect(await getProfileItem('extract-sub')).toBeUndefined()
    expect(existsSync(path.join(testDir, 'profiles', 'extract-sub.yaml'))).toBe(false)
    const after = parse(readFileSync(path.join(testDir, 'profiles', 'local.yaml'), 'utf8'))
    expect(after.proxies.map((node: { name: string }) => node.name)).toEqual(['ManualNode'])
    expect(after['proxy-groups'][0].proxies).toEqual(['DIRECT'])
    expect(after.rules).toEqual(['MATCH,PROXY'])
  })

  it('unbinds a historical nodeSource subscription via updateProfileItem(item, null) and allows saving overrides', async () => {
    await updateProfileConfig((config) => {
      config.items.push({
        id: 'sub-1',
        type: 'remote',
        name: 'Sub1',
        url: 'https://example.test/sub1'
      })
      return config
    })
    writeFileSync(
      path.join(testDir, 'profiles', 'sub-1.yaml'),
      stringify({ proxies: [{ name: 'N1', type: 'http', server: '127.0.0.1', port: 8080 }] })
    )
    await configureLocalSource('sub-1', {
      mode: 'group',
      providerName: 'SubProvider',
      targetGroups: ['PROXY']
    })
    const bound = await getProfileItem('sub-1')
    if (!bound) throw new Error('Expected sub-1 profile item to exist')
    expect(bound.nodeSource).toBeTruthy()

    // 即使调用方传入的 item 仍带着旧的 nodeSource，updateProfileItem(..., null) 也必须将其清理并抹除
    await updateProfileItem({ ...bound, name: 'Sub1 Standalone', override: ['custom-ov'] }, null)

    const unbound = await getProfileItem('sub-1')
    expect(unbound).toMatchObject({ id: 'sub-1', name: 'Sub1 Standalone', override: ['custom-ov'] })
    expect(unbound?.nodeSource).toBeUndefined()
    expect(existsSync(path.join(testDir, 'profiles', 'sub-1.yaml'))).toBe(true)

    const localYaml = parse(readFileSync(path.join(testDir, 'profiles', 'local.yaml'), 'utf8'))
    expect(localYaml['proxy-providers']).toEqual({})
    expect(localYaml['proxy-groups'][0].proxies).toEqual(['DIRECT'])

    // 目标本地配置已不存在时，仍可完成历史绑定解绑
    await updateProfileConfig((config) => {
      config.items.push({
        id: 'orphan-sub',
        type: 'remote',
        name: 'Orphan',
        url: 'https://example.test/orphan',
        nodeSource: {
          localProfileId: 'missing-local',
          name: 'Orphan',
          mode: 'http',
          prefix: '[Orphan] '
        }
      })
      return config
    })
    const orphan = await getProfileItem('orphan-sub')
    if (!orphan) throw new Error('Expected orphan-sub profile item to exist')
    await updateProfileItem({ ...orphan, override: ['ov'] }, null)
    const unboundOrphan = await getProfileItem('orphan-sub')
    expect(unboundOrphan?.nodeSource).toBeUndefined()
    expect(unboundOrphan?.override).toEqual(['ov'])
  })

  it('deletes a proxy-provider via saveLocalProvider(null) and clears bound nodeSource metadata', async () => {
    await updateProfileConfig((config) => {
      config.items.push(
        { id: 'bound-http', type: 'remote', name: 'BoundHttp', url: 'https://example.test/http' },
        { id: 'bound-other', type: 'remote', name: 'Other', url: 'https://example.test/other' }
      )
      return config
    })
    await configureLocalSource('bound-http', {
      mode: 'group',
      providerName: 'TargetProvider',
      targetGroups: ['PROXY']
    })
    await configureLocalSource('bound-other', {
      mode: 'group',
      providerName: 'OtherProvider',
      targetGroups: ['PROXY']
    })

    const localYaml = parse(readFileSync(path.join(testDir, 'profiles', 'local.yaml'), 'utf8'))
    const expected = localYaml['proxy-providers'].TargetProvider
    mocks.send.mockClear()

    await saveLocalProvider('proxy-providers', 'TargetProvider', 'TargetProvider', null, expected)

    const updated = parse(readFileSync(path.join(testDir, 'profiles', 'local.yaml'), 'utf8'))
    expect(updated['proxy-providers']).not.toHaveProperty('TargetProvider')
    expect(updated['proxy-providers']).toHaveProperty('OtherProvider')
    expect(updated['proxy-groups'][0].use).toEqual(['OtherProvider'])
    expect((await getProfileItem('bound-http'))?.nodeSource).toBeUndefined()
    expect((await getProfileItem('bound-other'))?.nodeSource).toMatchObject({
      name: 'OtherProvider'
    })
    expect(mocks.send).toHaveBeenCalledWith('profileConfigUpdated')

    // 继续删除最后一个 provider，策略组应自动回退 DIRECT
    await saveLocalProvider(
      'proxy-providers',
      'OtherProvider',
      'OtherProvider',
      null,
      updated['proxy-providers'].OtherProvider
    )
    const finalLocal = parse(readFileSync(path.join(testDir, 'profiles', 'local.yaml'), 'utf8'))
    expect(finalLocal['proxy-providers']).toEqual({})
    expect(finalLocal['proxy-groups'][0].use).toEqual([])
    expect(finalLocal['proxy-groups'][0].proxies).toEqual(['DIRECT'])
    expect((await getProfileItem('bound-other'))?.nodeSource).toBeUndefined()
  })
})

describe('local profile consistency', () => {
  it('renames a proxy-provider with proxy-groups[].use and nodeSource binding', async () => {
    await updateProfileConfig((config) => {
      config.items.push({
        id: 'bound-rename',
        type: 'remote',
        name: 'BoundRename',
        url: 'https://example.test/rename'
      })
      return config
    })
    await configureLocalSource('bound-rename', {
      mode: 'group',
      providerName: 'OldProvider',
      targetGroups: ['PROXY']
    })
    const localFile = path.join(testDir, 'profiles', 'local.yaml')
    const before = parse(readFileSync(localFile, 'utf8'))
    before['proxy-groups'][0].use = ['OldProvider', 'OldProvider']
    writeFileSync(localFile, stringify(before))
    const oldProvider = before['proxy-providers'].OldProvider
    mocks.send.mockClear()

    await saveLocalProvider(
      'proxy-providers',
      'OldProvider',
      'NewProvider',
      oldProvider,
      oldProvider
    )

    const after = parse(readFileSync(localFile, 'utf8'))
    expect(after['proxy-providers']).not.toHaveProperty('OldProvider')
    expect(after['proxy-providers'].NewProvider).toEqual(oldProvider)
    expect(after['proxy-groups'][0].use).toEqual(['NewProvider'])
    expect((await getProfileItem('bound-rename'))?.nodeSource).toMatchObject({
      name: 'NewProvider'
    })
    expect(mocks.send).toHaveBeenCalledWith('profileConfigUpdated')
  })

  it('scopes inactive local profile node and export operations without reloading core', async () => {
    await updateProfileConfig((config) => {
      config.items.push({ id: 'inactive-local', type: 'local', name: 'Inactive' })
      return config
    })
    const inactiveDraft = defaultLocalDraft()
    inactiveDraft.modules.general = 'mixed-port: 7895\nmode: rule\n'
    inactiveDraft.modules.proxies = stringify([
      { name: 'InactiveNode', type: 'http', server: '127.0.0.1', port: 8080 }
    ])
    inactiveDraft.modules['proxy-groups'] = stringify([
      { name: 'INACTIVE', type: 'select', proxies: ['InactiveNode', 'DIRECT'] }
    ])
    inactiveDraft.modules.rules = '- MATCH,INACTIVE\n'
    const inactiveFile = path.join(testDir, 'profiles', 'inactive-local.yaml')
    writeFileSync(inactiveFile, compileLocalConfig(inactiveDraft).yaml)
    const activeFile = path.join(testDir, 'profiles', 'local.yaml')
    const activeBefore = readFileSync(activeFile, 'utf8')

    const inactive = await getLocalConfig('inactive-local')
    expect(parse(inactive.modules.general)['mixed-port']).toBe(7895)
    expect(parse((await getLocalConfig()).modules.general)['mixed-port']).toBe(7890)

    mocks.showSaveDialog.mockResolvedValue({ canceled: true, filePath: undefined })
    const exported = await exportLocalConfig('inactive-local')
    expect(exported.errors).toEqual([])
    const exportedConfig = parse(exported.yaml)
    expect(exportedConfig['mixed-port']).toBe(7895)
    expect(exportedConfig.proxies.map((node: { name: string }) => node.name)).toEqual([
      'InactiveNode'
    ])

    const node = await getLocalNode('InactiveNode', 'inactive-local')
    expect(node).toMatchObject({ name: 'InactiveNode', port: 8080 })
    await expect(getLocalNode('InactiveNode')).rejects.toThrow('找不到节点')

    await createLocalNodes(
      [{ name: 'AddedNode', type: 'http', server: '127.0.0.1', port: 8081 }],
      'inactive-local'
    )
    const afterCreate = parse(readFileSync(inactiveFile, 'utf8'))
    expect(afterCreate.proxies.map((item: { name: string }) => item.name)).toEqual([
      'InactiveNode',
      'AddedNode'
    ])
    expect(readFileSync(activeFile, 'utf8')).toBe(activeBefore)

    const added = await getLocalNode('AddedNode', 'inactive-local')
    await saveLocalNode('AddedNode', { ...added, port: 8082 }, added, 'inactive-local')
    expect((await getLocalNode('AddedNode', 'inactive-local')).port).toBe(8082)
    expect(readFileSync(activeFile, 'utf8')).toBe(activeBefore)

    const updated = await getLocalNode('AddedNode', 'inactive-local')
    await removeLocalNode('AddedNode', updated, 'inactive-local')
    const afterRemove = parse(readFileSync(inactiveFile, 'utf8'))
    expect(afterRemove.proxies.map((item: { name: string }) => item.name)).toEqual(['InactiveNode'])
    expect(readFileSync(activeFile, 'utf8')).toBe(activeBefore)
    expect((await getProfileConfig()).current).toBe('local')
    expect(mocks.hotReload).not.toHaveBeenCalled()
  })
})
