import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import EditFileModal from './edit-file-modal'
import EditInfoModal from './edit-info-modal'

const { hooks, ipc, reportError } = vi.hoisted(() => ({
  hooks: {
    state: [] as unknown[],
    cursor: 0
  },
  ipc: {
    getOverride: vi.fn<(id: string, ext: string) => Promise<string>>(),
    setOverride: vi.fn<(id: string, ext: string, content: string) => Promise<void>>(),
    mihomoHotReloadConfig: vi.fn<() => Promise<void>>()
  },
  reportError: vi.fn()
}))

// Run the component handlers in Vitest's Node environment.
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useState(initial: unknown) {
    const slot = hooks.cursor++
    if (!(slot in hooks.state))
      hooks.state[slot] = typeof initial === 'function' ? initial() : initial
    return [
      hooks.state[slot],
      (next: unknown) => {
        hooks.state[slot] = typeof next === 'function' ? next(hooks.state[slot]) : next
      }
    ]
  },
  useEffect: () => {}
}))

vi.mock('@heroui/react', () =>
  Object.fromEntries(
    [
      'Button',
      'Input',
      'Modal',
      'ModalBody',
      'ModalContent',
      'ModalFooter',
      'ModalHeader',
      'Switch'
    ].map((name) => [name, name])
  )
)
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@renderer/utils/ipc', () => ipc)
vi.mock('@renderer/components/base/toast', () => ({ toast: { error: reportError } }))
vi.mock('../base/base-editor', () => ({ BaseEditor: 'BaseEditor' }))
vi.mock('../base/base-setting-item', () => ({ default: 'SettingItem' }))

type ButtonProps = { isLoading?: boolean; onPress: () => Promise<void> }

function elements(node: ReactNode): Array<ReactElement<{ children?: ReactNode }>> {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement<{ children?: ReactNode }>(node)) return []
  return [node, ...elements(node.props.children)]
}

function render(component: () => ReactNode | Promise<ReactNode>): ReactNode {
  hooks.cursor = 0
  const tree = component()
  if (tree instanceof Promise) throw new Error('Expected a synchronous component')
  return tree
}

function button(tree: ReactNode, label: string): ButtonProps {
  const match = elements(tree).find(
    (element) => element.type === 'Button' && element.props.children === label
  )
  if (!match) throw new Error(`Missing button ${label}`)
  return match.props as unknown as ButtonProps
}

const item: IOverrideItem = {
  id: 'override-1',
  name: 'Old name',
  type: 'local',
  ext: 'js',
  global: false,
  updated: 0
}

beforeEach(() => {
  vi.resetAllMocks()
  hooks.state = []
  ipc.mihomoHotReloadConfig.mockResolvedValue()
  ipc.setOverride.mockResolvedValue()
})

describe('override info editor', () => {
  function renderInfo(
    updateOverrideItem: (i: IOverrideItem) => Promise<void>,
    onClose: () => void
  ) {
    return render(() => EditInfoModal({ item, updateOverrideItem, onClose }))
  }

  it('saves a new name without reloading the core (#2366)', async () => {
    const updateOverrideItem = vi.fn().mockResolvedValue(undefined)
    const onClose = vi.fn()
    hooks.state[0] = { ...item, name: 'New name' }

    await button(renderInfo(updateOverrideItem, onClose), 'common.save').onPress()

    expect(updateOverrideItem).toHaveBeenCalledWith({ ...item, name: 'New name' })
    expect(ipc.mihomoHotReloadConfig).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('reloads the core when the global switch changes', async () => {
    const updateOverrideItem = vi.fn().mockResolvedValue(undefined)
    const onClose = vi.fn()
    hooks.state[0] = { ...item, global: true }

    await button(renderInfo(updateOverrideItem, onClose), 'common.save').onPress()

    expect(ipc.mihomoHotReloadConfig).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('shows the save as loading and reports a failed reload without closing', async () => {
    let finishReload!: (error: Error) => void
    ipc.mihomoHotReloadConfig.mockReturnValue(
      new Promise<void>((_resolve, reject) => {
        finishReload = reject
      })
    )
    const updateOverrideItem = vi.fn().mockResolvedValue(undefined)
    const onClose = vi.fn()
    hooks.state[0] = { ...item, global: true }

    const saving = button(renderInfo(updateOverrideItem, onClose), 'common.save').onPress()
    await vi.waitFor(() => expect(ipc.mihomoHotReloadConfig).toHaveBeenCalled())
    expect(button(renderInfo(updateOverrideItem, onClose), 'common.save').isLoading).toBe(true)

    finishReload(new Error('reload failed'))
    await saving

    expect(reportError).toHaveBeenCalledWith('Error: reload failed')
    expect(onClose).not.toHaveBeenCalled()
    expect(button(renderInfo(updateOverrideItem, onClose), 'common.save').isLoading).toBe(false)
  })
})

describe('override file editor', () => {
  function renderFile(inUse: boolean, onClose: () => void) {
    return render(() => EditFileModal({ id: item.id, language: 'javascript', inUse, onClose }))
  }

  it('saves an override the running config does not use without reloading (#2366)', async () => {
    const onClose = vi.fn()
    hooks.state[0] = 'module.exports = 1'

    await button(renderFile(false, onClose), 'common.confirm').onPress()

    expect(ipc.setOverride).toHaveBeenCalledWith(item.id, 'js', 'module.exports = 1')
    expect(ipc.mihomoHotReloadConfig).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('reloads the core after saving an override that is in use', async () => {
    const onClose = vi.fn()

    await button(renderFile(true, onClose), 'common.confirm').onPress()

    expect(ipc.setOverride).toHaveBeenCalled()
    expect(ipc.mihomoHotReloadConfig).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })
})
