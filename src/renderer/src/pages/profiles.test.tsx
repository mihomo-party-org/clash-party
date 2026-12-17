import { isValidElement, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Profiles from './profiles'

const h = vi.hoisted(() => ({
  hooks: {
    state: [] as unknown[],
    refs: [] as Array<{ current: unknown }>,
    effects: [] as Array<() => void>,
    stateCursor: 0,
    refCursor: 0,
    mounted: false
  },
  navigate: vi.fn(),
  toast: { error: vi.fn(), warning: vi.fn() },
  ipc: {
    getFilePath: vi.fn(),
    getLocalConfig: vi.fn(),
    readTextFile: vi.fn(),
    subStoreCollections: vi.fn(),
    subStoreSubs: vi.fn(),
    updatePluginProfile: vi.fn()
  },
  pluginFile: {
    subscribePluginFile: vi.fn(),
    takePendingPluginFile: vi.fn()
  },
  profileConfig: {
    addProfileItem: vi.fn(),
    setProfileConfig: vi.fn(),
    removeProfileItem: vi.fn(),
    changeCurrentProfile: vi.fn(),
    mutateProfileConfig: vi.fn()
  },
  pluginConfig: { mutatePluginConfig: vi.fn() },
  appConfig: {
    useSubStore: true,
    useCustomSubStore: false,
    customSubStoreUrl: ''
  },
  swr: {
    subs: [] as Array<{ name: string; displayName?: string; tag?: string[]; icon?: string }>,
    collections: [] as Array<{ name: string; displayName?: string; tag?: string[]; icon?: string }>
  }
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
  useEffect(effect: () => void) {
    if (!h.hooks.mounted) h.hooks.effects.push(effect)
  },
  useMemo: (compute: () => unknown) => compute(),
  useCallback: (callback: unknown) => callback
}))

vi.mock('@heroui/react', () =>
  Object.fromEntries(
    [
      'Button',
      'Checkbox',
      'Chip',
      'Divider',
      'Dropdown',
      'DropdownItem',
      'DropdownMenu',
      'DropdownTrigger',
      'Input'
    ].map((name) => [name, name])
  )
)
vi.mock('@dnd-kit/core', () => ({
  DndContext: 'DndContext',
  closestCenter: vi.fn(),
  PointerSensor: vi.fn(),
  useSensor: () => ({}),
  useSensors: () => []
}))
vi.mock('@dnd-kit/sortable', () => ({ SortableContext: 'SortableContext' }))
vi.mock('react-router-dom', () => ({ useNavigate: () => h.navigate }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('swr', () => ({
  default: (key: unknown) => ({
    data:
      key === 'subStoreSubs'
        ? h.swr.subs
        : key === 'subStoreCollections'
          ? h.swr.collections
          : undefined,
    mutate: vi.fn()
  })
}))
vi.mock('@renderer/hooks/use-profile-config', () => ({
  useProfileConfig: () => ({
    profileConfig: { current: '', items: [] },
    setProfileConfig: h.profileConfig.setProfileConfig,
    addProfileItem: h.profileConfig.addProfileItem,
    removeProfileItem: h.profileConfig.removeProfileItem,
    changeCurrentProfile: h.profileConfig.changeCurrentProfile,
    mutateProfileConfig: h.profileConfig.mutateProfileConfig
  })
}))
vi.mock('@renderer/hooks/use-app-config', () => ({
  useAppConfig: () => ({
    appConfig: h.appConfig,
    mutateAppConfig: vi.fn(),
    patchAppConfig: vi.fn()
  })
}))
vi.mock('@renderer/hooks/use-plugin-config', () => ({
  usePluginConfig: () => ({
    pluginConfig: { items: [] },
    mutatePluginConfig: h.pluginConfig.mutatePluginConfig
  })
}))
vi.mock('@renderer/utils/ipc', () => h.ipc)
vi.mock('@renderer/utils/plugin-file-open', () => h.pluginFile)
vi.mock('@renderer/components/base/toast', () => ({ toast: h.toast }))
vi.mock('@renderer/components/base/base-page', () => ({ default: 'BasePage' }))
vi.mock('@renderer/components/base/substore-icon', () => ({ default: 'SubStoreIcon' }))
vi.mock('@renderer/components/profiles/profile-item', () => ({ default: 'ProfileItem' }))
vi.mock('@renderer/components/profiles/edit-info-modal', () => ({ default: 'EditInfoModal' }))
vi.mock('@renderer/components/plugins/plugin-item', () => ({ default: 'PluginItem' }))
vi.mock('@renderer/components/plugins/plugin-install-modal', () => ({
  default: 'PluginInstallModal'
}))

interface FakeDropEvent {
  preventDefault: () => void
  stopPropagation: () => void
  dataTransfer: { files: File[] }
}

type DropHandler = (event: FakeDropEvent) => Promise<void> | void

let dropHandler: DropHandler | undefined
let pageElement: {
  addEventListener: ReturnType<typeof vi.fn>
  removeEventListener: ReturnType<typeof vi.fn>
}

function elements(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement<Record<string, unknown>>(node)) return []
  const { children, header, endContent, startContent } = node.props
  return [
    node,
    ...elements(children as ReactNode),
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

function renderProfiles(): ReactNode {
  h.hooks.stateCursor = 0
  h.hooks.refCursor = 0
  const tree = Profiles({})
  if (tree instanceof Promise) throw new Error('Expected a synchronous component')
  h.hooks.mounted = true
  return tree
}

function importButton(
  tree: ReactNode
): ReactElement<{ onPress: () => Promise<void>; isLoading?: boolean; isDisabled?: boolean }> {
  return requireElement(
    tree,
    'Button',
    (element) => element.props.children === 'profiles.import' && !element.props.isIconOnly
  )
}

function urlInput(tree: ReactNode): ReactElement<{
  value: string
  onValueChange: (value: string) => void
  onKeyUp: (event: KeyboardEvent<HTMLInputElement>) => void
}> {
  return requireElement(
    tree,
    'Input',
    (element) => element.props.placeholder === 'profiles.input.placeholder'
  )
}

function dropdownMenu(
  tree: ReactNode,
  itemKey: string
): ReactElement<{ onAction: (key: string) => Promise<void> | void }> {
  const menu = elements(tree)
    .filter((element) => element.type === 'DropdownMenu')
    .find((element) =>
      elements(element).some((child) => child.type === 'DropdownItem' && child.key === itemKey)
    )
  if (!menu) throw new Error(`Missing dropdown menu item ${itemKey}`)
  return menu as unknown as ReactElement<{ onAction: (key: string) => Promise<void> | void }>
}

function subStoreButton(tree: ReactNode): ReactElement<{ isLoading?: boolean }> {
  return requireElement(tree, 'Button', (element) => element.props.title === 'Sub-Store')
}

function hasElement(tree: ReactNode, type: string): boolean {
  return elements(tree).some((element) => element.type === type)
}

function flushPromises(): Promise<void> {
  return (async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve()
  })()
}

function setupPageEffects(tree: ReactNode): void {
  const page = requireElement<{ ref?: { current: unknown } }>(tree, 'BasePage')
  const ref = page.props.ref
  if (!ref) throw new Error('Missing BasePage ref')
  ref.current = pageElement
  for (const effect of h.hooks.effects) effect()
}

async function triggerDrop(files: File[]): Promise<void> {
  if (!dropHandler) throw new Error('Missing drop handler')
  await dropHandler({
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    dataTransfer: { files }
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  h.hooks.state = []
  h.hooks.refs = []
  h.hooks.effects = []
  h.hooks.mounted = false
  h.appConfig.useSubStore = true
  h.appConfig.useCustomSubStore = false
  h.appConfig.customSubStoreUrl = ''
  h.swr.subs = []
  h.swr.collections = []
  h.profileConfig.addProfileItem.mockReset().mockResolvedValue(true)
  h.profileConfig.setProfileConfig.mockReset().mockResolvedValue(true)
  h.profileConfig.removeProfileItem.mockReset().mockResolvedValue(true)
  h.ipc.readTextFile.mockReset().mockResolvedValue('proxies: []\n')
  h.ipc.getFilePath.mockReset().mockResolvedValue([])
  h.pluginFile.takePendingPluginFile.mockReset().mockReturnValue(undefined)
  h.pluginFile.subscribePluginFile.mockReset().mockReturnValue(() => {})
  dropHandler = undefined
  pageElement = {
    addEventListener: vi.fn((type: string, handler: DropHandler) => {
      if (type === 'drop') dropHandler = handler
    }),
    removeEventListener: vi.fn()
  }
  vi.stubGlobal('window', {
    electron: { ipcRenderer: { on: vi.fn(() => () => {}), send: vi.fn() } },
    api: {
      webUtils: {
        getPathForFile: vi.fn((file: File) => `/tmp/${file.name}`)
      }
    }
  })
})

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('profiles URL import', () => {
  it('imports a trimmed URL directly and clears the input after success', async () => {
    const initial = renderProfiles()
    urlInput(initial).props.onValueChange('  https://example.com/sub  ')
    const tree = renderProfiles()

    await importButton(tree).props.onPress()

    expect(h.profileConfig.addProfileItem).toHaveBeenCalledExactlyOnceWith({
      name: '',
      type: 'remote',
      url: 'https://example.com/sub',
      useProxy: false
    })
    expect(urlInput(renderProfiles()).props.value).toBe('')
    expect(hasElement(renderProfiles(), 'EditInfoModal')).toBe(false)
  })

  it('keeps the URL when addProfileItem reports failure', async () => {
    h.profileConfig.addProfileItem.mockResolvedValue(false)
    const initial = renderProfiles()
    urlInput(initial).props.onValueChange('https://fail.example/sub')
    const tree = renderProfiles()

    await importButton(tree).props.onPress()

    expect(h.profileConfig.addProfileItem).toHaveBeenCalledExactlyOnceWith({
      name: '',
      type: 'remote',
      url: 'https://fail.example/sub',
      useProxy: false
    })
    expect(urlInput(renderProfiles()).props.value).toBe('https://fail.example/sub')
  })

  it('imports on Enter with a trimmed URL and ignores whitespace-only input', async () => {
    const initial = renderProfiles()
    urlInput(initial).props.onValueChange('  https://enter.example/sub  ')
    const tree = renderProfiles()
    urlInput(tree).props.onKeyUp({
      key: 'Enter',
      currentTarget: { value: '  https://enter.example/sub  ' }
    } as unknown as KeyboardEvent<HTMLInputElement>)
    await flushPromises()

    expect(h.profileConfig.addProfileItem).toHaveBeenCalledExactlyOnceWith({
      name: '',
      type: 'remote',
      url: 'https://enter.example/sub',
      useProxy: false
    })
    expect(urlInput(renderProfiles()).props.value).toBe('')

    h.profileConfig.addProfileItem.mockClear()
    urlInput(renderProfiles()).props.onValueChange('   ')
    const blankTree = renderProfiles()
    expect(importButton(blankTree).props.isDisabled).toBe(true)
    urlInput(blankTree).props.onKeyUp({
      key: 'Enter',
      currentTarget: { value: '   ' }
    } as unknown as KeyboardEvent<HTMLInputElement>)
    await flushPromises()
    expect(h.profileConfig.addProfileItem).not.toHaveBeenCalled()
  })

  it('blocks repeated clicks and Enter imports while a URL import is in flight', async () => {
    let finishImport: (value: boolean) => void = () => {}
    h.profileConfig.addProfileItem.mockReturnValue(
      new Promise<boolean>((resolve) => {
        finishImport = resolve
      })
    )
    const initial = renderProfiles()
    urlInput(initial).props.onValueChange('https://slow.example/sub')
    const tree = renderProfiles()
    const button = importButton(tree)

    const pending = button.props.onPress()
    void button.props.onPress()
    urlInput(tree).props.onKeyUp({
      key: 'Enter',
      currentTarget: { value: 'https://slow.example/sub' }
    } as unknown as KeyboardEvent<HTMLInputElement>)
    await flushPromises()

    expect(h.profileConfig.addProfileItem).toHaveBeenCalledTimes(1)
    expect(importButton(renderProfiles()).props.isLoading).toBe(true)

    finishImport(true)
    await pending
    expect(importButton(renderProfiles()).props.isLoading).toBe(false)
    expect(urlInput(renderProfiles()).props.value).toBe('')
  })
})

describe('profiles file and Sub-Store imports', () => {
  it.each(['local.yml', 'local.yaml'])(
    'imports dropped %s configs directly without opening EditInfoModal',
    async (fileName) => {
      setupPageEffects(renderProfiles())
      const file = new File(['proxies: []'], fileName)

      await triggerDrop([file])

      expect(h.ipc.readTextFile).toHaveBeenCalledWith(`/tmp/${fileName}`)
      expect(h.profileConfig.addProfileItem).toHaveBeenCalledExactlyOnceWith({
        name: fileName,
        type: 'local',
        file: 'proxies: []\n'
      })
      expect(hasElement(renderProfiles(), 'EditInfoModal')).toBe(false)
    }
  )

  it('keeps opening PluginInstallModal for dropped .cpx files', async () => {
    setupPageEffects(renderProfiles())
    const file = new File(['plugin'], 'sample.cpx')

    await triggerDrop([file])

    const tree = renderProfiles()
    const modal = requireElement<{ initialFile?: File }>(tree, 'PluginInstallModal')
    expect(modal.props.initialFile).toBe(file)
    expect(h.profileConfig.addProfileItem).not.toHaveBeenCalled()
  })

  it.each([
    {
      key: 'sub-airport',
      kind: 'sub' as const,
      expected: {
        name: 'Airport Sub',
        substore: true,
        type: 'remote',
        url: '/download/airport',
        useProxy: false
      }
    },
    {
      key: 'collection-bundle',
      kind: 'collection' as const,
      expected: {
        name: 'Bundle Collection',
        substore: true,
        type: 'remote',
        url: '/download/collection/bundle',
        useProxy: false
      }
    }
  ])('imports $kind entries directly without EditInfoModal', async ({ key, expected }) => {
    h.swr.subs = [{ name: 'airport', displayName: 'Airport Sub', tag: ['main'] }]
    h.swr.collections = [{ name: 'bundle', displayName: 'Bundle Collection' }]
    const tree = renderProfiles()

    await dropdownMenu(tree, key).props.onAction(key)

    expect(h.profileConfig.addProfileItem).toHaveBeenCalledExactlyOnceWith(expected)
    expect(hasElement(renderProfiles(), 'EditInfoModal')).toBe(false)
  })

  it('shows Sub-Store importing state and ignores repeated actions while in flight', async () => {
    let finishImport: (value: boolean) => void = () => {}
    h.profileConfig.addProfileItem.mockReturnValue(
      new Promise<boolean>((resolve) => {
        finishImport = resolve
      })
    )
    h.swr.subs = [{ name: 'airport', displayName: 'Airport Sub' }]
    let tree = renderProfiles()

    const pending = dropdownMenu(tree, 'sub-airport').props.onAction('sub-airport')
    expect(h.profileConfig.addProfileItem).toHaveBeenCalledTimes(1)
    tree = renderProfiles()
    expect(subStoreButton(tree).props.isLoading).toBe(true)

    await dropdownMenu(tree, 'sub-airport').props.onAction('sub-airport')
    expect(h.profileConfig.addProfileItem).toHaveBeenCalledTimes(1)

    finishImport(true)
    await pending
    expect(subStoreButton(renderProfiles()).props.isLoading).toBe(false)
  })

  it('imports + -> open local configs directly without opening EditInfoModal', async () => {
    h.ipc.getFilePath.mockResolvedValue(['/tmp/imported.yaml'])
    h.ipc.readTextFile.mockResolvedValue('proxies: []\n')
    const tree = renderProfiles()

    await dropdownMenu(tree, 'open').props.onAction('open')

    expect(h.ipc.getFilePath).toHaveBeenCalledWith(['yml', 'yaml'])
    expect(h.ipc.readTextFile).toHaveBeenCalledWith('/tmp/imported.yaml')
    expect(h.profileConfig.addProfileItem).toHaveBeenCalledExactlyOnceWith({
      name: 'imported.yaml',
      type: 'local',
      file: 'proxies: []\n'
    })
    expect(hasElement(renderProfiles(), 'EditInfoModal')).toBe(false)
  })

  it('keeps + -> import opening EditInfoModal without clearing the URL input', async () => {
    const initial = renderProfiles()
    urlInput(initial).props.onValueChange('https://keep.example/sub')
    const tree = renderProfiles()

    await dropdownMenu(tree, 'import').props.onAction('import')

    const next = renderProfiles()
    const modal = requireElement<{ mode?: string; onImported?: unknown }>(next, 'EditInfoModal')
    expect(modal.props.mode).toBe('import')
    expect('onImported' in modal.props).toBe(false)
    expect(urlInput(next).props.value).toBe('https://keep.example/sub')
  })
})
