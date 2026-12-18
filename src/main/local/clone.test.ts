import { expect, it, vi } from 'vitest'
import { cloneLocal } from './clone'

it('isolates nested configuration on Electron 22 without structuredClone', () => {
  vi.stubGlobal('structuredClone', undefined)
  try {
    const original = { proxies: [{ name: 'A' }], optional: undefined }
    const copy = cloneLocal(original)
    expect(copy).toStrictEqual(original)
    copy.proxies[0].name = 'B'
    expect(original.proxies[0].name).toBe('A')
  } finally {
    vi.unstubAllGlobals()
  }
})
