import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import EditInfoModal from './edit-info-modal'

const h = vi.hoisted(() => ({
  hooks: {
    state: [] as unknown[],
    refs: [] as Array<{ current: unknown }>,
    effectDeps: [] as Array<readonly unknown[] | undefined>,
    cleanups: [] as Array<(() => void) | undefined>,
    pending: [] as Array<{ slot: number; effect: () => void | (() => void) | undefined }>,
    stateCursor: 0,
    refCursor: 0,
    effectCursor: 0
  },
  ipc: {
    addProfileItem: vi.fn<(item: IProfileItem, options?: unknown) => Promise<IProfileItem>>(),
    updateProfileItem: vi.fn<(item: IProfileItem, options?: unknown) => Promise<void>>(),
    addProfileUpdater: vi.fn<() => void>(),
    mihomoHotReloadConfig: vi.fn<() => Promise<void>>(),
    getProfileImportInfo: vi.fn<(item: { url: string }) => Promise<Partial<IProfileItem>>>(),
    getLocalConfig: vi.fn<(id?: string) => Promise<{ modules: Record<string, string> }>>(),
    previewLocalConfig: vi.fn<(id?: string) => Promise<{ references: { outbounds: string[] } }>>(),
    getFilePath: vi.fn<() => Promise<string[]>>(),
    readTextFile: vi.fn<() => Promise<string>>()
  },
  toast: { error: vi.fn() },
  swr: { mutate: vi.fn() },
  profileConfig: { mutateProfileConfig: vi.fn() },
  overrideConfig: { overrideConfig: { items: [] as IOverrideItem[] } },
  onImported: vi.fn(),
  onClose: vi.fn()
}))

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useState(initial: unknown) {
    const slot = h.hooks.stateCursor++
    if (!(slot in h.hooks.state))
      h.hooks.state[slot] = typeof initial === 'function' ? initial() : initial
    return [
      h.hooks.state[slot],
      (next: unknown) => {
        h.hooks.state[slot] = typeof next === 'function' ? next(h.hooks.state[slot]) : next
      }
    ]
  },
  useRef(initial: unknown) {
    const slot = h.hooks.refCursor++
    if (!(slot in h.hooks.refs)) h.hooks.refs[slot] = { current: initial }
    return h.hooks.refs[slot]
  },
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
    const slot = h.hooks.effectCursor++
    const previous = h.hooks.effectDeps[slot]
    const changed =
      !previous ||
      !deps ||
      previous.length !== deps.length ||
      deps.some((dep, index) => !Object.is(dep, previous[index]))
    if (changed) {
      h.hooks.pending.push({ slot, effect })
      h.hooks.effectDeps[slot] = deps
    }
  }
}))

vi.mock('@heroui/react', () => ({
  ...Object.fromEntries(
    [
      'Button',
      'Checkbox',
      'Input',
      'Modal',
      'ModalBody',
      'ModalContent',
      'ModalFooter',
      'ModalHeader',
      'Select',
      'SelectItem',
      'Switch',
      'Tabs',
      'Tab',
      'Tooltip',
      'Dropdown',
      'DropdownTrigger',
      'DropdownMenu',
      'DropdownItem'
    ].map((name) => [name, name])
  ),
  cn: (...values: unknown[]) => values.filter(Boolean).join(' ')
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@renderer/hooks/use-override-config', () => ({
  useOverrideConfig: () => h.overrideConfig
}))
vi.mock('@renderer/hooks/use-profile-config', () => ({
  useProfileConfig: () => h.profileConfig
}))
vi.mock('swr', () => ({ useSWRConfig: () => h.swr }))
vi.mock('@renderer/utils/ipc', () => h.ipc)
vi.mock('@renderer/components/base/toast', () => ({ toast: h.toast }))
vi.mock('../base/base-setting-item', () => ({ default: 'SettingItem' }))
vi.mock('../local/provider-options', () => ({ default: 'ProviderOptions' }))
vi.mock('react-icons/md', () => ({
  MdDeleteForever: 'MdDeleteForever',
  MdInfoOutline: 'MdInfoOutline'
}))
vi.mock('react-icons/fa6', () => ({ FaPlus: 'FaPlus' }))
vi.mock('cron-validator', () => ({ isValidCron: () => false }))

const importItem: IProfileItem = {
  id: '',
  type: 'remote',
  name: '',
  url: 'https://example.test/sub.yaml',
  override: [],
  useProxy: false
}

function elements(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement<Record<string, unknown>>(node)) return []
  const { children, actions, header, endContent, startContent } = node.props
  return [
    node,
    ...elements(children as ReactNode),
    ...elements(actions as ReactNode),
    ...elements(header as ReactNode),
    ...elements(endContent as ReactNode),
    ...elements(startContent as ReactNode)
  ]
}

function requireElement<P>(
  tree: ReactNode,
  type: string,
  predicate?: (element: ReactElement<Record<string, unknown>>) => boolean
): ReactElement<P> {
  const match = elements(tree).find(
    (element) => element.type === type && (!predicate || predicate(element))
  )
  if (!match) throw new Error(`Missing element ${type}`)
  return match as unknown as ReactElement<P>
}

function fieldControl<P>(
  tree: ReactNode,
  title: string,
  type: string,
  predicate?: (element: ReactElement<Record<string, unknown>>) => boolean
): ReactElement<P> {
  const setting = requireElement(tree, 'SettingItem', (element) => element.props.title === title)
  return requireElement(setting, type, predicate)
}

function renderModal(item: IProfileItem, mode: 'edit' | 'import' = 'import'): ReactNode {
  h.hooks.stateCursor = 0
  h.hooks.refCursor = 0
  h.hooks.effectCursor = 0
  const tree = EditInfoModal({
    item,
    mode,
    onImported: h.onImported,
    onClose: h.onClose
  })
  if (tree instanceof Promise) throw new Error('Expected a synchronous component')
  return tree
}

async function flushEffects(): Promise<void> {
  while (h.hooks.pending.length) {
    const next = h.hooks.pending.shift()
    if (!next) break
    h.hooks.cleanups[next.slot]?.()
    const cleanup = next.effect()
    h.hooks.cleanups[next.slot] = typeof cleanup === 'function' ? cleanup : undefined
  }
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

async function importWithMetadata(info: Partial<IProfileItem>): Promise<ReactNode> {
  h.ipc.getProfileImportInfo.mockResolvedValueOnce(info)
  renderModal(importItem)
  await flushEffects()
  await vi.advanceTimersByTimeAsync(300)
  for (let i = 0; i < 5; i++) await Promise.resolve()
  const tree = renderModal(importItem)
  await flushEffects()
  return tree
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  h.hooks.state = []
  h.hooks.refs = []
  h.hooks.effectDeps = []
  h.hooks.cleanups = []
  h.hooks.pending = []
  h.hooks.stateCursor = 0
  h.hooks.refCursor = 0
  h.hooks.effectCursor = 0
  h.overrideConfig.overrideConfig = { items: [] }
  h.ipc.addProfileItem.mockResolvedValue({ ...importItem, id: 'imported' })
  h.ipc.updateProfileItem.mockResolvedValue(undefined)
  h.ipc.addProfileUpdater.mockReturnValue(undefined)
  h.ipc.mihomoHotReloadConfig.mockResolvedValue(undefined)
  h.ipc.getLocalConfig.mockResolvedValue({ modules: { 'proxy-groups': '[]' } })
  h.ipc.previewLocalConfig.mockResolvedValue({ references: { outbounds: ['DIRECT'] } })
  vi.stubGlobal('window', { electron: { ipcRenderer: { send: vi.fn() } } })
})

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('EditInfoModal subscription import', () => {
  it('defaults autoUpdate to true and saves it for imported subscriptions', async () => {
    const item = { ...importItem, name: 'My Profile' }
    const tree = renderModal(item)

    const autoUpdate = fieldControl<{ isSelected: boolean }>(
      tree,
      'profiles.editInfo.autoUpdate',
      'Switch'
    )
    expect(autoUpdate.props.isSelected).toBe(true)

    const importButton = requireElement<{ onPress: () => Promise<void> }>(
      tree,
      'Button',
      (element) => element.props.children === 'profiles.import'
    )
    await importButton.props.onPress()

    expect(h.ipc.addProfileItem).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'My Profile', autoUpdate: true }),
      undefined
    )
    expect(h.onClose).toHaveBeenCalledOnce()
  })

  it('keeps metadata home as placeholder and clears untouched auto-filled name on save', async () => {
    const tree = await importWithMetadata({
      name: 'fallback-name',
      home: 'https://provider.example'
    })

    const nameInput = fieldControl<{ value: string }>(tree, 'profiles.editInfo.name', 'Input')
    expect(nameInput.props.value).toBe('fallback-name')
    const homeInput = requireElement<{ value: string; placeholder: string }>(
      tree,
      'Input',
      (element) => element.props['aria-label'] === 'profiles.editInfo.customHome'
    )
    expect(homeInput.props.value).toBe('')
    expect(homeInput.props.placeholder).toBe('https://provider.example')

    const importButton = requireElement<{ onPress: () => Promise<void> }>(
      tree,
      'Button',
      (element) => element.props.children === 'profiles.import'
    )
    await importButton.props.onPress()

    expect(h.ipc.addProfileItem).toHaveBeenCalledWith(
      expect.objectContaining({
        name: '',
        home: 'https://provider.example',
        autoUpdate: true
      }),
      undefined
    )
    const submitted = h.ipc.addProfileItem.mock.calls[0]?.[0]
    expect(submitted).not.toHaveProperty('customHome')
  })

  it('preserves a manually renamed subscription name on save', async () => {
    const tree = await importWithMetadata({
      name: 'fallback-name',
      home: 'https://provider.example'
    })
    const nameInput = fieldControl<{ onValueChange: (value: string) => void }>(
      tree,
      'profiles.editInfo.name',
      'Input'
    )
    nameInput.props.onValueChange('Manual Name')
    const updated = renderModal(importItem)
    await flushEffects()

    const importButton = requireElement<{ onPress: () => Promise<void> }>(
      updated,
      'Button',
      (element) => element.props.children === 'profiles.import'
    )
    await importButton.props.onPress()

    expect(h.ipc.addProfileItem).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Manual Name' }),
      undefined
    )
  })

  it('loads local proxy groups in import mode and submits selected target groups', async () => {
    h.ipc.getLocalConfig.mockResolvedValueOnce({
      modules: {
        'proxy-groups': JSON.stringify([
          { name: 'Proxy', type: 'select', proxies: ['DIRECT'] },
          { name: 'Auto', type: 'url-test', proxies: ['DIRECT'] }
        ])
      }
    })
    const tree = renderModal(importItem)
    await flushEffects()

    const tabs = requireElement<{ onSelectionChange: (key: string) => void }>(tree, 'Tabs')
    tabs.props.onSelectionChange('group')
    renderModal(importItem)
    await flushEffects()
    const loading = renderModal(importItem)
    await flushEffects()

    expect(h.ipc.getLocalConfig).toHaveBeenCalledWith(undefined)
    expect(
      elements(loading).some(
        (element) => element.type === 'SettingItem' && element.props.title === '关联代理组'
      )
    ).toBe(true)
    const checkbox = requireElement<{
      isSelected: boolean
      onValueChange: (value: boolean) => void
    }>(loading, 'Checkbox', (element) => element.props.children === 'Proxy')
    expect(checkbox.props.isSelected).toBe(false)
    checkbox.props.onValueChange(true)
    const selected = renderModal(importItem)
    await flushEffects()

    const selectedCheckbox = requireElement<{ isSelected: boolean }>(
      selected,
      'Checkbox',
      (element) => element.props.children === 'Proxy'
    )
    expect(selectedCheckbox.props.isSelected).toBe(true)
    const importButton = requireElement<{ onPress: () => Promise<void> }>(
      selected,
      'Button',
      (element) => element.props.children === 'profiles.import'
    )
    await importButton.props.onPress()

    expect(h.ipc.addProfileItem).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'remote', url: importItem.url }),
      expect.objectContaining({ mode: 'group', targetGroups: ['Proxy'] })
    )
  })

  it('sends custom provider headers when probing metadata as a group source', async () => {
    const tree = renderModal(importItem)
    await flushEffects()
    const tabs = requireElement<{ onSelectionChange: (key: string) => void }>(tree, 'Tabs')
    tabs.props.onSelectionChange('group')
    const sourceTree = renderModal(importItem)
    await flushEffects()

    const providerOptions = requireElement<{
      onHeadersChange: (rows: Array<{ name: string; values: string }>) => void
    }>(sourceTree, 'ProviderOptions')
    providerOptions.props.onHeadersChange([
      { name: '   ', values: '' },
      { name: 'X-Empty', values: '' },
      { name: 'X-Custom', values: 'first\nsecond' },
      { name: 'user-agent', values: 'Custom-UA' },
      { name: 'Authorization', values: 'Bearer custom' },
      { name: 'x-custom', values: 'duplicate' },
      { name: 'X-Trace', values: 'trace-id' }
    ])
    renderModal(importItem)
    await flushEffects()
    h.ipc.getProfileImportInfo.mockResolvedValue({})
    await vi.advanceTimersByTimeAsync(300)
    for (let i = 0; i < 5; i++) await Promise.resolve()

    expect(h.ipc.getProfileImportInfo).toHaveBeenCalledTimes(1)
    expect(h.ipc.getProfileImportInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        url: importItem.url,
        requestHeaders: {
          'X-Custom': ['first', 'second'],
          'X-Trace': ['trace-id']
        }
      })
    )
  })

  it('keeps autoUpdate off when editing a legacy subscription without autoUpdate', async () => {
    const item = { ...importItem, name: 'Old Subscription' }
    const tree = renderModal(item, 'edit')

    const autoUpdate = fieldControl<{ isSelected: boolean }>(
      tree,
      'profiles.editInfo.autoUpdate',
      'Switch'
    )
    expect(autoUpdate.props.isSelected).toBe(false)

    const saveButton = requireElement<{ onPress: () => Promise<void> }>(
      tree,
      'Button',
      (element) => element.props.children === 'common.save'
    )
    await saveButton.props.onPress()

    const submitted = h.ipc.updateProfileItem.mock.calls[0]?.[0]
    expect(submitted).toMatchObject({ name: 'Old Subscription' })
    expect(submitted?.autoUpdate).not.toBe(true)
    expect(h.onClose).toHaveBeenCalledOnce()
  })

  it('does not toast when loading local config fails in import mode', async () => {
    h.ipc.getLocalConfig.mockRejectedValueOnce(new Error('local config unavailable'))
    const tree = renderModal(importItem)
    await flushEffects()
    const tabs = requireElement<{ onSelectionChange: (key: string) => void }>(tree, 'Tabs')
    tabs.props.onSelectionChange('group')
    renderModal(importItem)
    await flushEffects()

    expect(h.toast.error).not.toHaveBeenCalled()
  })
})
