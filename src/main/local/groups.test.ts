import { expect, it } from 'vitest'
import { defaultLocalDraft } from '../../shared/local-config'
import { addLocalGroup, readLocalGroups, updateLocalGroup } from './groups'

const pool = {
  name: 'Pool',
  type: 'load-balance',
  proxies: ['DIRECT', 'REJECT'],
  strategy: 'consistent-hashing',
  'hash-key': 'in-user'
}

it('drops the hash key when a load balancer switches to round-robin', () => {
  const draft = addLocalGroup(defaultLocalDraft(), pool)
  const edited = { ...pool, strategy: 'round-robin' }
  const next = updateLocalGroup(draft, pool.name, edited, pool)

  expect(readLocalGroups(next).at(-1)).toEqual({
    name: pool.name,
    type: pool.type,
    proxies: pool.proxies,
    strategy: 'round-robin'
  })
  expect(edited['hash-key']).toBe('in-user')
})

it('preserves the hash key for sticky sessions', () => {
  const draft = addLocalGroup(defaultLocalDraft(), pool)
  const edited = { ...pool, strategy: 'sticky-sessions' }
  const next = updateLocalGroup(draft, pool.name, edited, pool)

  expect(readLocalGroups(next).at(-1)).toEqual(edited)
})
