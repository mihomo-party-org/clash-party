import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  refs: [] as Array<{ current: unknown }>,
  refCursor: 0,
  mutate: vi.fn(),
  send: vi.fn(),
  ipcSet: vi.fn(),
  ipcAdd: vi.fn(),
  ipcRemove: vi.fn(),
  showError: vi.fn(),
  t: vi.fn<(key: string) => string>()
}))

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  const useEffect = (): void => {}
  return {
    ...actual,
    default: { ...actual, useEffect },
    useRef(initial: unknown) {
      const slot = h.refCursor++
      if (!(slot in h.refs)) h.refs[slot] = { current: initial }
      return h.refs[slot]
    },
    useCallback: (callback: unknown) => callback,
    useEffect
  }
})
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: h.t }) }))
vi.mock('@renderer/utils/error-display', () => ({ showError: h.showError }))
vi.mock('@renderer/utils/ipc', () => ({
  setProfileConfig: h.ipcSet,
  addProfileItem: h.ipcAdd,
  removeProfileItem: h.ipcRemove,
  getProfileConfig: vi.fn()
}))
vi.mock('./create-config-context', () => ({
  createConfigContext: () => ({
    Provider: 'ConfigProvider',
    useConfig: () => ({ config: undefined, mutate: h.mutate })
  })
}))

interface ProfileConfigContextValue {
  setProfileConfig: (config: IProfileConfig) => Promise<boolean>
  addProfileItem: (item: Partial<IProfileItem>) => Promise<boolean>
  removeProfileItem: (id: string) => Promise<boolean>
  mutateProfileConfig: () => void
}

function findContextValue(node: ReactNode): ProfileConfigContextValue | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findContextValue(child)
      if (found) return found
    }
    return undefined
  }
  if (!isValidElement<Record<string, unknown>>(node)) return undefined
  const value = node.props.value
  if (value && typeof value === 'object' && 'addProfileItem' in value) {
    return value as ProfileConfigContextValue
  }
  return findContextValue(node.props.children as ReactNode)
}

async function loadContext(): Promise<ProfileConfigContextValue> {
  const { ProfileConfigProvider } = await import('./use-profile-config')
  const root = ProfileConfigProvider({ children: null })
  if (!isValidElement<{ children?: ReactNode }>(root)) {
    throw new Error('Missing ConfigProvider element')
  }
  const wrapper = root.props.children as ReactElement<{ children?: ReactNode }>
  if (!isValidElement(wrapper)) throw new Error('Missing profile config wrapper')
  const Wrapper = wrapper.type as (props: { children?: ReactNode }) => ReactNode
  const value = findContextValue(Wrapper({ children: null }))
  if (!value) throw new Error('Missing profile config context value')
  return value
}

beforeEach(() => {
  vi.resetAllMocks()
  h.refs = []
  h.refCursor = 0
  h.t.mockImplementation((key: string) => key)
  h.showError.mockResolvedValue(undefined)
  h.ipcSet.mockResolvedValue(undefined)
  h.ipcAdd.mockResolvedValue(undefined)
  h.ipcRemove.mockResolvedValue(undefined)
  vi.stubGlobal('window', { electron: { ipcRenderer: { send: h.send } } })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('profile config actions', () => {
  it('returns true for successful set, add and remove actions', async () => {
    const context = await loadContext()
    const config: IProfileConfig = { current: 'a', items: [] }

    await expect(context.setProfileConfig(config)).resolves.toBe(true)
    await expect(context.addProfileItem({ name: 'demo' })).resolves.toBe(true)
    await expect(context.removeProfileItem('a')).resolves.toBe(true)

    expect(h.ipcSet).toHaveBeenCalledExactlyOnceWith(config)
    expect(h.ipcAdd).toHaveBeenCalledExactlyOnceWith({ name: 'demo' })
    expect(h.ipcRemove).toHaveBeenCalledExactlyOnceWith('a')
    expect(h.showError).not.toHaveBeenCalled()
    expect(h.mutate).toHaveBeenCalledTimes(3)
    expect(h.send).toHaveBeenCalledTimes(3)
    expect(h.send).toHaveBeenCalledWith('updateTrayMenu')
  })

  it('shows the matching error and returns false when an action fails', async () => {
    const context = await loadContext()
    h.ipcSet.mockRejectedValueOnce(new Error('save failed'))
    h.ipcAdd.mockRejectedValueOnce(new Error('add failed'))
    h.ipcRemove.mockRejectedValueOnce(new Error('remove failed'))

    await expect(context.setProfileConfig({ current: 'a', items: [] })).resolves.toBe(false)
    await expect(context.addProfileItem({ name: 'demo' })).resolves.toBe(false)
    await expect(context.removeProfileItem('a')).resolves.toBe(false)

    expect(h.showError).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ message: 'save failed' }),
      'common.error.saveProfileConfigFailed'
    )
    expect(h.showError).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ message: 'add failed' }),
      'common.error.addProfileFailed'
    )
    expect(h.showError).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ message: 'remove failed' }),
      'common.error.deleteProfileFailed'
    )
    expect(h.mutate).toHaveBeenCalledTimes(3)
    expect(h.send).toHaveBeenCalledTimes(3)
  })
})
