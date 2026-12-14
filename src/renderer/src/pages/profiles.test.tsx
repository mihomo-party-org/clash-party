import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SWRConfig, unstable_serialize } from 'swr'
import { assert, describe, expect, it, vi } from 'vitest'
import { defaultLocalDraft } from '../../../shared/local-config'
import type ProfileItem from '../components/profiles/profile-item'
import Profiles from './profiles'

type CardProps = React.ComponentProps<typeof ProfileItem>

const { useProfileConfig, renderCard } = vi.hoisted(() => ({
  useProfileConfig: vi.fn(),
  renderCard: vi.fn((_props: CardProps) => null)
}))

vi.mock('@renderer/hooks/use-profile-config', () => ({ useProfileConfig }))
vi.mock('@renderer/hooks/use-app-config', () => ({
  useAppConfig: () => ({ appConfig: { useSubStore: false } })
}))
vi.mock('@renderer/hooks/use-plugin-config', () => ({ usePluginConfig: () => ({}) }))
vi.mock('@renderer/components/profiles/profile-item', () => ({ default: renderCard }))
vi.mock('@renderer/components/base/base-page', () => ({
  default: ({ children }: { children: React.ReactNode }) => children
}))
vi.mock('@renderer/components/base/toast', () => ({ toast: {} }))
vi.mock('@renderer/components/base/substore-icon', () => ({ default: null }))
vi.mock('@renderer/components/plugins/plugin-item', () => ({ default: null }))
vi.mock('@renderer/components/plugins/plugin-install-modal', () => ({ default: null }))
vi.mock('@renderer/components/profiles/edit-info-modal', () => ({ default: null }))
vi.mock('@renderer/utils/ipc', () => ({}))
vi.mock('@renderer/utils/plugin-file-open', () => ({}))
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const url = 'https://example.test/shared'
const items: IProfileItem[] = [
  { id: 'local', type: 'local', name: 'Local' },
  {
    id: 'bound',
    type: 'remote',
    name: 'Shared',
    url,
    nodeSource: { localProfileId: 'local', name: 'Shared', mode: 'http', prefix: '' }
  },
  { id: 'same-name', type: 'remote', name: 'Shared', url: 'https://example.test/other' },
  { id: 'same-url', type: 'remote', name: 'Other', url }
]

function renderProfiles(current: string, changeCurrentProfile: (id: string) => Promise<void>) {
  const local = defaultLocalDraft()
  local.modules['proxy-providers'] = `Shared: {type: http, url: ${url}}`
  const fallback = {
    [unstable_serialize(['profileSourceConfigs', ['local']])]: new Map([['local', local]])
  }
  useProfileConfig.mockReturnValue({ profileConfig: { items, current }, changeCurrentProfile })
  renderCard.mockClear()
  renderToStaticMarkup(
    <SWRConfig value={{ fallback }}>
      <Profiles />
    </SWRConfig>
  )
  return renderCard.mock.calls.map(([props]) => props)
}

describe('subscription selection', () => {
  it.each(['bound', 'same-name', 'same-url'])(
    'keeps the %s subscription selectable',
    async (id) => {
      const changeCurrentProfile = vi.fn<(id: string) => Promise<void>>()
      const cards = renderProfiles('local', changeCurrentProfile)
      const target = cards.find((card) => card.info.id === id)
      assert.isDefined(target?.onPress, `Missing selection handler for ${id}`)
      expect(target.source?.profileId).toBe(id === 'bound' ? id : undefined)
      expect(changeCurrentProfile).not.toHaveBeenCalled()

      await target.onPress()
      expect(changeCurrentProfile).toHaveBeenCalledExactlyOnceWith(id)

      const updated = renderProfiles(id, changeCurrentProfile)
      expect(updated.filter((card) => card.isCurrent).map((card) => card.info.id)).toEqual([id])
    }
  )
})
