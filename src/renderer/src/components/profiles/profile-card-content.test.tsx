import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ProfileCard from '../sider/profile-card'
import ProfileCardContent from './profile-card-content'

const { hooks, profileState } = vi.hoisted(() => ({
  hooks: {
    state: [] as unknown[],
    cursor: 0
  },
  profileState: {
    profileConfig: undefined as { current?: string; items: IProfileItem[] } | undefined
  }
}))

// Run the components in Vitest's Node environment.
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
  }
}))

vi.mock('@heroui/react', () =>
  Object.fromEntries(
    ['Button', 'Card', 'CardBody', 'CardFooter', 'Chip', 'Progress', 'Tooltip'].map((name) => [
      name,
      name
    ])
  )
)
vi.mock('@dnd-kit/sortable', () => ({
  useSortable: () => ({
    attributes: {},
    listeners: {},
    setNodeRef: vi.fn(),
    transform: null,
    transition: undefined,
    isDragging: false
  })
}))
vi.mock('@dnd-kit/utilities', () => ({
  CSS: { Transform: { toString: () => undefined } }
}))
vi.mock('react-router-dom', () => ({ useLocation: () => ({ pathname: '/profiles' }) }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@renderer/hooks/use-app-config', () => ({
  useAppConfig: () => ({ appConfig: {}, patchAppConfig: vi.fn() })
}))
vi.mock('@renderer/hooks/use-profile-config', () => ({
  useProfileConfig: () => ({
    profileConfig: profileState.profileConfig,
    addProfileItem: vi.fn()
  })
}))
vi.mock('@renderer/utils/calc', () => ({
  calcPercent: () => 0,
  calcTraffic: (value: number) => String(value)
}))
vi.mock('@renderer/utils/dayjs', () => {
  const dayjs = Object.assign(() => ({ fromNow: () => 'now' }), {
    extend: vi.fn(),
    locale: vi.fn()
  })
  return { default: dayjs }
})
vi.mock('react-icons/cg', () => ({ CgLoadbarDoc: 'CgLoadbarDoc' }))
vi.mock('react-icons/io', () => ({ IoMdRefresh: 'IoMdRefresh' }))
vi.mock('react-icons/ti', () => ({ TiFolder: 'TiFolder' }))
vi.mock('../sider/sider-item', () => ({ default: 'SiderItem' }))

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

function hasChip(tree: ReactNode, label: string): boolean {
  return elements(tree).some(
    (element) => element.type === 'Chip' && element.props.children === label
  )
}

beforeEach(() => {
  vi.resetAllMocks()
  hooks.state = []
  hooks.cursor = 0
  profileState.profileConfig = undefined
})

describe('ProfileCardContent local badge', () => {
  it('shows the local badge for a normal local profile', () => {
    const tree = render(() =>
      ProfileCardContent({
        info: { type: 'local', name: 'Local', updated: 0 },
        actions: null
      })
    )

    expect(hasChip(tree, 'profiles.local')).toBe(true)
  })

  it('does not show the local badge for a local plugin profile', () => {
    const tree = render(() =>
      ProfileCardContent({
        info: {
          type: 'local',
          name: 'Plugin',
          updated: 0,
          pluginId: 'plugin-1'
        },
        actions: null
      })
    )

    expect(hasChip(tree, 'profiles.local')).toBe(false)
  })

  it('shows the remote badge for a remote profile without extra', () => {
    const tree = render(() =>
      ProfileCardContent({
        info: { type: 'remote', name: 'Remote', updated: 0 },
        actions: null
      })
    )

    expect(hasChip(tree, 'profiles.remote')).toBe(true)
  })
})

describe('sider ProfileCard local badge', () => {
  it('shows the local badge for the default fallback profile', () => {
    profileState.profileConfig = { current: undefined, items: [] }
    const tree = render(() => ProfileCard({}))

    expect(hasChip(tree, 'sider.cards.local')).toBe(true)
  })

  it('does not show the local badge for a local plugin profile', () => {
    profileState.profileConfig = {
      current: 'plugin',
      items: [
        {
          id: 'plugin',
          type: 'local',
          name: 'Plugin',
          updated: 0,
          pluginId: 'plugin-1'
        }
      ]
    }
    const tree = render(() => ProfileCard({}))

    expect(hasChip(tree, 'sider.cards.local')).toBe(false)
  })
})
