import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import RuleSourcesField, { sanitizeRuleSources, SELF_RULE_SOURCE } from './rule-sources-field'

const h = vi.hoisted(() => ({
  items: [] as IProfileItem[]
}))

vi.mock('@heroui/react', () => ({
  ...Object.fromEntries(
    ['Button', 'Dropdown', 'DropdownTrigger', 'DropdownMenu', 'DropdownItem'].map((n) => [n, n])
  ),
  cn: (...values: unknown[]) => values.filter(Boolean).join(' ')
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@renderer/hooks/use-profile-config', () => ({
  useProfileConfig: () => ({ profileConfig: { items: h.items } })
}))
vi.mock('../base/base-setting-item', () => ({ default: 'SettingItem' }))

function collectElements(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) return node.flatMap(collectElements)
  if (!isValidElement<Record<string, unknown>>(node)) return []
  return [node, ...collectElements(node.props.children as ReactNode)]
}

beforeEach(() => {
  h.items = [
    { id: 'main', name: 'Main', type: 'remote' },
    { id: 'r1', name: 'Custom Rules', type: 'local' },
    { id: 'r2', name: 'Subscribed Rules', type: 'remote' },
    { id: 'nested', name: 'Nested Composite', type: 'local', ruleSources: ['r1', 'r2'] }
  ]
})

describe('RuleSourcesField (renderer)', () => {
  it('excludes profiles that already have ruleSources from available candidates', () => {
    const tree = RuleSourcesField({
      profileId: 'main',
      profileName: 'Main',
      value: undefined,
      onChange: vi.fn()
    }) as ReactNode
    const items = collectElements(tree).filter((el) => el.type === 'DropdownItem')
    const keys = items.map((el) => String(el.key ?? ''))
    expect(keys).toContain('r1')
    expect(keys).toContain('r2')
    expect(keys).not.toContain('nested')
  })

  it('defaults first added source to [source, self] in edit mode and supports removing self', () => {
    const onChange = vi.fn()
    const emptyTree = RuleSourcesField({
      profileId: 'main',
      profileName: 'Main',
      value: undefined,
      onChange
    }) as ReactNode
    const menu = collectElements(emptyTree).find((el) => el.type === 'DropdownMenu')
    ;(menu?.props.onAction as (key: string) => void)('r1')
    expect(onChange).toHaveBeenLastCalledWith(['r1', 'main'])

    const filledTree = RuleSourcesField({
      profileId: 'main',
      value: ['r1', 'main', 'r2'],
      onChange
    }) as ReactNode
    const deleteButtons = collectElements(filledTree).filter(
      (el) => el.type === 'Button' && el.props['aria-label'] === 'common.delete'
    )
    ;(deleteButtons[1].props.onPress as () => void)()
    expect(onChange).toHaveBeenLastCalledWith(['r1', 'r2'])
  })

  it('uses SELF_RULE_SOURCE placeholder in import mode (empty profileId) so new profile own rules are preserved', () => {
    const onChange = vi.fn()
    const importTree = RuleSourcesField({
      profileId: '',
      profileName: 'New Sub',
      value: undefined,
      onChange
    }) as ReactNode
    const menu = collectElements(importTree).find((el) => el.type === 'DropdownMenu')
    ;(menu?.props.onAction as (key: string) => void)('r1')
    expect(onChange).toHaveBeenLastCalledWith(['r1', SELF_RULE_SOURCE])

    expect(sanitizeRuleSources(['r1', SELF_RULE_SOURCE], '', h.items)).toEqual([
      'r1',
      SELF_RULE_SOURCE
    ])
    expect(sanitizeRuleSources([SELF_RULE_SOURCE], '', h.items)).toBeUndefined()
  })
})
