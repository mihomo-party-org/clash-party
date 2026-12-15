import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SubStore from './substore'

interface FakeContainer {
  getBoundingClientRect: ReturnType<typeof vi.fn>
}

interface Rect {
  left: number
  top: number
  width: number
  height: number
}

interface EffectEntry {
  deps: unknown[]
  cleanup?: () => void
}

const h = vi.hoisted(() => ({
  hooks: {
    state: [] as unknown[],
    refs: [] as Array<{ current: unknown }>,
    effectEntries: [] as Array<EffectEntry | undefined>,
    pending: [] as Array<{
      slot: number
      effect: () => void | (() => void)
      deps?: unknown[]
    }>,
    stateCursor: 0,
    refCursor: 0,
    effectCursor: 0
  },
  t: (key: string) => key,
  appConfig: {
    useSubStore: true,
    useCustomSubStore: false,
    customSubStoreUrl: ''
  },
  ipc: {
    ensureSubStoreServices: vi.fn(),
    hideSubStoreView: vi.fn(),
    shouldUseSubStoreNativeView: vi.fn(),
    showSubStoreView: vi.fn(),
    subStoreFrontendPort: vi.fn(),
    subStorePort: vi.fn(),
    startSubStoreFrontendServer: vi.fn(),
    startSubStoreBackendServer: vi.fn(),
    stopSubStoreFrontendServer: vi.fn(),
    stopSubStoreBackendServer: vi.fn(),
    downloadSubStore: vi.fn()
  },
  open: vi.fn(),
  window: {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  },
  requestAnimationFrame: vi.fn(),
  cancelAnimationFrame: vi.fn()
}))

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useState(initial: unknown) {
    const slot = h.hooks.stateCursor++
    if (!(slot in h.hooks.state)) {
      h.hooks.state[slot] = typeof initial === 'function' ? initial() : initial
    }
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
  useEffect(effect: () => void | (() => void), deps?: unknown[]) {
    const slot = h.hooks.effectCursor++
    const previous = h.hooks.effectEntries[slot]
    const changed =
      !previous ||
      !deps ||
      deps.length !== previous.deps.length ||
      deps.some((value, index) => !Object.is(value, previous.deps[index]))
    if (changed) {
      h.hooks.pending.push({ slot, effect, deps })
    }
  }
}))

vi.mock('@heroui/react', () => ({ Button: 'Button' }))
vi.mock('@renderer/components/base/base-page', () => ({ default: 'BasePage' }))
vi.mock('@renderer/hooks/use-app-config', () => ({
  useAppConfig: () => ({
    appConfig: h.appConfig,
    mutateAppConfig: vi.fn(),
    patchAppConfig: vi.fn()
  })
}))
vi.mock('@renderer/utils/ipc', () => h.ipc)
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: h.t }) }))
vi.mock('react-icons/hi', () => ({ HiExternalLink: 'HiExternalLink' }))
vi.mock('react-icons/io', () => ({ IoMdCloudDownload: 'IoMdCloudDownload' }))

const expectedUrl = 'http://127.0.0.1:14122?api=http://127.0.0.1:38324'
const defaultRect: Rect = { left: 10, top: 20, width: 300, height: 200 }

let container: FakeContainer
let currentRect: Rect = { ...defaultRect }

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

function hasElement(tree: ReactNode, type: string): boolean {
  return elements(tree).some((element) => element.type === type)
}

function placeholderDiv(tree: ReactNode): ReactElement<Record<string, unknown>> | undefined {
  return elements(tree).find(
    (element) => element.type === 'div' && element.props.className === 'w-full h-full'
  )
}

function renderSubStore(): ReactNode {
  h.hooks.stateCursor = 0
  h.hooks.refCursor = 0
  h.hooks.effectCursor = 0
  const tree = SubStore({})
  if (tree instanceof Promise) throw new Error('Expected a synchronous component')
  for (const element of elements(tree)) {
    if (element.type !== 'div') continue
    const ref = element.props.ref as { current: unknown } | null | undefined
    if (ref && typeof ref === 'object') ref.current = container
  }
  return tree
}

function commitEffects(): void {
  const pending = h.hooks.pending.splice(0)
  for (const { slot, effect, deps } of pending) {
    h.hooks.effectEntries[slot]?.cleanup?.()
    const cleanup = effect()
    const entry: EffectEntry = { deps: deps ?? [] }
    if (typeof cleanup === 'function') entry.cleanup = cleanup
    h.hooks.effectEntries[slot] = entry
  }
}

function unmountEffects(): void {
  for (const entry of h.hooks.effectEntries) entry?.cleanup?.()
  h.hooks.effectEntries = []
}

function flushPromises(): Promise<void> {
  return (async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve()
  })()
}

async function mountSubStore(): Promise<ReactNode> {
  renderSubStore()
  commitEffects()
  await flushPromises()
  const tree = renderSubStore()
  commitEffects()
  await flushPromises()
  return tree
}

beforeEach(() => {
  vi.resetAllMocks()
  h.hooks.state = []
  h.hooks.refs = []
  h.hooks.effectEntries = []
  h.hooks.pending = []
  h.hooks.stateCursor = 0
  h.hooks.refCursor = 0
  h.hooks.effectCursor = 0
  h.t = (key: string) => key
  h.appConfig = { useSubStore: true, useCustomSubStore: false, customSubStoreUrl: '' }
  currentRect = { ...defaultRect }
  container = {
    getBoundingClientRect: vi.fn(() => currentRect)
  }
  h.ipc.ensureSubStoreServices.mockResolvedValue({ backendPort: 38324, frontendPort: 14122 })
  h.ipc.shouldUseSubStoreNativeView.mockResolvedValue(false)
  h.ipc.showSubStoreView.mockResolvedValue(true)
  h.ipc.hideSubStoreView.mockResolvedValue(undefined)
  vi.stubGlobal('window', h.window)
  vi.stubGlobal('open', h.open)
  vi.stubGlobal('requestAnimationFrame', h.requestAnimationFrame)
  vi.stubGlobal('cancelAnimationFrame', h.cancelAnimationFrame)
  vi.stubGlobal('Notification', class {})
})

afterEach(() => {
  unmountEffects()
  vi.unstubAllGlobals()
})

describe('SubStore page', () => {
  it('keeps the iframe when native view is not used', async () => {
    const tree = await mountSubStore()

    const iframe = requireElement<{ src: string; className: string; allow: string }>(tree, 'iframe')
    expect(iframe.props.src).toBe(expectedUrl)
    expect(iframe.props.className).toBe('w-full h-full')
    expect(iframe.props.allow).toBe('clipboard-write; clipboard-read')
    expect(placeholderDiv(tree)).toBeUndefined()
    expect(h.ipc.showSubStoreView).not.toHaveBeenCalled()
    expect(h.ipc.hideSubStoreView).not.toHaveBeenCalled()
  })

  it('does not render an iframe before native view detection resolves', async () => {
    let resolveNative: (value: boolean) => void = () => {}
    h.ipc.shouldUseSubStoreNativeView.mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveNative = resolve
      })
    )

    renderSubStore()
    commitEffects()
    await flushPromises()

    let tree = renderSubStore()
    commitEffects()
    expect(hasElement(tree, 'iframe')).toBe(false)
    expect(placeholderDiv(tree)).toBeUndefined()

    resolveNative(false)
    await flushPromises()
    tree = renderSubStore()
    commitEffects()
    expect(hasElement(tree, 'iframe')).toBe(true)
  })

  it('falls back to the iframe when native view detection fails', async () => {
    h.ipc.shouldUseSubStoreNativeView.mockRejectedValue(new Error('detect failed'))

    const tree = await mountSubStore()

    expect(hasElement(tree, 'iframe')).toBe(true)
    expect(placeholderDiv(tree)).toBeUndefined()
  })

  it('opens the shared Sub-Store URL in the browser', async () => {
    const tree = await mountSubStore()

    const button = requireElement<{ onPress: () => void }>(
      tree,
      'Button',
      (element) => element.props.title === 'substore.openInBrowser'
    )
    button.props.onPress()

    expect(h.open).toHaveBeenCalledWith(expectedUrl)
  })

  it('renders a placeholder and syncs bounds to the native view when enabled', async () => {
    h.ipc.shouldUseSubStoreNativeView.mockResolvedValue(true)

    const tree = await mountSubStore()

    expect(placeholderDiv(tree)).toBeDefined()
    expect(hasElement(tree, 'iframe')).toBe(false)
    expect(h.ipc.showSubStoreView).toHaveBeenCalledTimes(1)
    expect(h.ipc.showSubStoreView).toHaveBeenCalledWith(expectedUrl, {
      x: 10,
      y: 20,
      width: 300,
      height: 200
    })
    expect(h.window.addEventListener).toHaveBeenCalledWith('resize', expect.any(Function))

    unmountEffects()

    expect(h.window.removeEventListener).toHaveBeenCalledWith('resize', expect.any(Function))
    expect(h.ipc.hideSubStoreView).toHaveBeenCalledTimes(1)
  })

  it('coalesces resize updates with requestAnimationFrame and cancels on unmount', async () => {
    h.ipc.shouldUseSubStoreNativeView.mockResolvedValue(true)
    await mountSubStore()

    const resizeCall = h.window.addEventListener.mock.calls.find((call) => call[0] === 'resize')
    if (!resizeCall) throw new Error('Missing resize listener')
    const resizeHandler = resizeCall[1] as () => void
    h.requestAnimationFrame.mockReturnValue(7)

    resizeHandler()
    expect(h.requestAnimationFrame).toHaveBeenCalledTimes(1)

    const frameCallback = h.requestAnimationFrame.mock.calls[0]?.[0] as FrameRequestCallback
    currentRect = { left: 30, top: 40, width: 500, height: 250 }
    frameCallback(0)
    expect(h.ipc.showSubStoreView).toHaveBeenLastCalledWith(expectedUrl, {
      x: 30,
      y: 40,
      width: 500,
      height: 250
    })

    h.requestAnimationFrame.mockReturnValue(9)
    resizeHandler()
    unmountEffects()

    expect(h.cancelAnimationFrame).toHaveBeenCalledWith(9)
    expect(h.ipc.hideSubStoreView).toHaveBeenCalledTimes(1)
    expect(h.window.removeEventListener).toHaveBeenCalledWith('resize', resizeHandler)
  })

  it('hides the old view and shows the new URL when the Sub-Store URL changes', async () => {
    h.ipc.shouldUseSubStoreNativeView.mockResolvedValue(true)
    await mountSubStore()
    expect(h.ipc.showSubStoreView).toHaveBeenCalledTimes(1)
    expect(h.ipc.hideSubStoreView).not.toHaveBeenCalled()

    h.appConfig = {
      useSubStore: true,
      useCustomSubStore: true,
      customSubStoreUrl: 'http://custom.example/api'
    }
    renderSubStore()
    commitEffects()

    expect(h.ipc.hideSubStoreView).toHaveBeenCalledTimes(1)
    expect(h.ipc.showSubStoreView).toHaveBeenCalledTimes(2)
    expect(h.ipc.showSubStoreView).toHaveBeenLastCalledWith(
      'http://127.0.0.1:14122?api=http://custom.example/api',
      { x: 10, y: 20, width: 300, height: 200 }
    )
  })
})
