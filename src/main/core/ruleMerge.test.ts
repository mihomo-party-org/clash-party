import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyProfileRuleSources,
  canAllowRuleOnlyProfile,
  hasRulePayload,
  mergeOrderedRuleBatches,
  normalizeRuleSources,
  prepareRuleOnlyValidationBase,
  pruneDeletedRuleSource,
  SELF_RULE_SOURCE,
  shouldReloadForProfileChange
} from './ruleMerge'

const h = vi.hoisted(() => ({
  current: 'main' as string | undefined,
  items: [] as IProfileItem[],
  profiles: {} as Record<string, Record<string, unknown>>
}))

vi.mock('../config', () => ({
  getProfileConfig: async () => ({ current: h.current, items: h.items }),
  getProfile: async (id: string) => {
    if (!(id in h.profiles)) throw new Error(`Missing profile ${id}`)
    return structuredClone(h.profiles[id])
  }
}))

vi.mock('../utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))

beforeEach(() => {
  h.current = 'main'
  h.items = []
  h.profiles = {}
})

describe('ruleMerge (main process)', () => {
  it('merges batches in exact specified order and drops intermediate MATCH rules', () => {
    const merged = mergeOrderedRuleBatches([
      ['DOMAIN-SUFFIX,my-custom.test,DIRECT', 'MATCH,REJECT'],
      ['DOMAIN-KEYWORD,extra,PROXY', 'match, DIRECT'],
      ['GEOIP,CN,DIRECT', 'MATCH,PROXY']
    ])

    expect(merged).toEqual([
      'DOMAIN-SUFFIX,my-custom.test,DIRECT',
      'DOMAIN-KEYWORD,extra,PROXY',
      'GEOIP,CN,DIRECT',
      'MATCH,PROXY'
    ])
  })

  it('retains the last source MATCH as fallback when the final non-empty batch has no MATCH', () => {
    const merged = mergeOrderedRuleBatches([
      ['DOMAIN,a.test,DIRECT', 'MATCH,REJECT'],
      ['DOMAIN,b.test,PROXY', 'MATCH,FALLBACK'],
      ['DOMAIN,c.test,DIRECT'],
      []
    ])

    expect(merged).toEqual([
      'DOMAIN,a.test,DIRECT',
      'DOMAIN,b.test,PROXY',
      'DOMAIN,c.test,DIRECT',
      'MATCH,FALLBACK'
    ])
  })

  it('normalizes rule sources, resolves SELF_RULE_SOURCE, and collapses self-only lists', () => {
    const valid = new Set(['main', 'custom', 'subRules'])
    expect(
      normalizeRuleSources(
        [' custom ', SELF_RULE_SOURCE, 'custom', '', 'ghost', 'subRules'],
        valid,
        'main'
      )
    ).toEqual(['custom', 'main', 'subRules'])
    expect(normalizeRuleSources([SELF_RULE_SOURCE], valid, 'main')).toEqual([])
    expect(normalizeRuleSources(['main'], valid, 'main')).toEqual([])
  })

  it('copies only referenced rule-providers and transitive sub-rules while keeping main DNS and proxy-groups', async () => {
    h.items = [
      { id: 'main', name: 'Main', type: 'remote', ruleSources: ['customRules', 'subRules'] },
      { id: 'customRules', name: 'Custom Rules', type: 'local' },
      { id: 'subRules', name: 'Subscribed Rules', type: 'remote' },
      { id: 'brokenSource', name: 'Broken', type: 'remote' }
    ]
    h.profiles = {
      customRules: {
        dns: { enable: true, nameserver: ['1.1.1.1'] },
        'proxy-groups': [{ name: 'OTHER', type: 'select', proxies: ['DIRECT'] }],
        'rule-providers': {
          usedSet: { type: 'http', behavior: 'domain', url: 'https://example.test/used.yaml' },
          transitiveSet: {
            type: 'http',
            behavior: 'domain',
            url: 'https://example.test/trans.yaml'
          },
          unusedSet: { type: 'http', behavior: 'domain', url: 'https://example.test/unused.yaml' },
          sharedSet: { type: 'http', behavior: 'domain', url: 'https://example.test/override.yaml' }
        },
        'sub-rules': {
          usedSub: ['RULE-SET,transitiveSet,PROXY'],
          unusedSub: ['DOMAIN,unused.test,DIRECT']
        },
        rules: ['RULE-SET,usedSet,DIRECT', 'SUB-RULE,(NETWORK,TCP),usedSub', 'MATCH,DIRECT']
      },
      subRules: {
        rules: ['DOMAIN-SUFFIX,github.com,PROXY', 'MATCH,PROXY']
      }
    }

    const baseProfile = {
      dns: { enable: true, nameserver: ['223.5.5.5'] },
      'proxy-groups': [{ name: 'PROXY', type: 'select', proxies: ['Node-1'] }],
      'rule-providers': {
        sharedSet: { type: 'http', behavior: 'domain', url: 'https://example.test/main.yaml' }
      },
      rules: ['DOMAIN-SUFFIX,own-rule.test,DIRECT', 'MATCH,DIRECT']
    } as unknown as IMihomoConfig

    // External-only merge + graceful skip of brokenSource + candidateSourceProfiles override
    const result = (await applyProfileRuleSources(
      baseProfile,
      'main',
      ['customRules', 'brokenSource', 'subRules'],
      undefined,
      {
        subRules: {
          rules: ['DOMAIN-SUFFIX,candidate-v2.test,PROXY', 'MATCH,PROXY']
        } as unknown as IMihomoConfig
      }
    )) as unknown as Record<string, unknown>

    expect(result.dns).toEqual({ enable: true, nameserver: ['223.5.5.5'] })
    expect(result['proxy-groups']).toEqual([{ name: 'PROXY', type: 'select', proxies: ['Node-1'] }])
    expect(result.rules).toEqual([
      'RULE-SET,usedSet,DIRECT',
      'SUB-RULE,(NETWORK,TCP),usedSub',
      'DOMAIN-SUFFIX,candidate-v2.test,PROXY',
      'MATCH,PROXY'
    ])
    expect(result['rule-providers']).toEqual({
      sharedSet: { type: 'http', behavior: 'domain', url: 'https://example.test/main.yaml' },
      usedSet: { type: 'http', behavior: 'domain', url: 'https://example.test/used.yaml' },
      transitiveSet: { type: 'http', behavior: 'domain', url: 'https://example.test/trans.yaml' }
    })
    expect(result['sub-rules']).toEqual({
      usedSub: ['RULE-SET,transitiveSet,PROXY']
    })
  })

  it('guards pure-rule validation so active or previously proxy-bearing profiles never degrade silently', async () => {
    h.current = 'main'
    h.items = [
      { id: 'main', name: 'Main', type: 'remote' },
      { id: 'airportBackup', name: 'Airport Backup', type: 'remote' },
      { id: 'pureRules', name: 'Pure Rules', type: 'remote' }
    ]
    h.profiles = {
      main: { proxies: [{ name: 'n1', type: 'ss' }], rules: ['MATCH,DIRECT'] },
      airportBackup: { proxies: [{ name: 'n2', type: 'ss' }], rules: ['MATCH,DIRECT'] },
      pureRules: { rules: ['DOMAIN-SUFFIX,example.com,PROXY'] }
    }

    expect(await canAllowRuleOnlyProfile('main')).toBe(false)
    expect(await canAllowRuleOnlyProfile('airportBackup')).toBe(false)
    expect(await canAllowRuleOnlyProfile('pureRules')).toBe(true)
    expect(await canAllowRuleOnlyProfile('brandNewRules')).toBe(true)

    h.current = undefined
    expect(await canAllowRuleOnlyProfile('brandNewRules')).toBe(false)
  })

  it('injects placeholder proxy-groups only when allowRuleOnly is true', () => {
    const pureRules = {
      rules: ['DOMAIN-SUFFIX,openai.com,PROXY', 'DOMAIN,local.test,DIRECT', 'MATCH,FINAL_GROUP']
    } as unknown as IMihomoConfig
    expect(hasRulePayload(pureRules)).toBe(true)
    expect(hasRulePayload({ foo: 1 })).toBe(false)
    expect(prepareRuleOnlyValidationBase(pureRules, false)).toBe(pureRules)

    const prepared = prepareRuleOnlyValidationBase(pureRules, true) as unknown as Record<
      string,
      unknown
    >
    expect(prepared['proxy-groups']).toEqual([
      { name: 'PROXY', type: 'select', proxies: ['DIRECT'] },
      { name: 'FINAL_GROUP', type: 'select', proxies: ['DIRECT'] }
    ])
  })

  it('flags reload on source update and cleans up deleted or self-only ruleSources', () => {
    const config: IProfileConfig = {
      current: 'main',
      items: [
        { id: 'main', name: 'Main', type: 'remote', ruleSources: ['custom', 'main'] },
        { id: 'custom', name: 'Custom', type: 'local' },
        { id: 'other', name: 'Other', type: 'remote', ruleSources: ['custom', 'keep'] }
      ]
    }

    expect(shouldReloadForProfileChange('main', config)).toBe(true)
    expect(shouldReloadForProfileChange('custom', config)).toBe(true)
    expect(shouldReloadForProfileChange('other', config)).toBe(false)

    expect(pruneDeletedRuleSource(config.items, 'custom')).toBe(true)
    expect('ruleSources' in config.items[0]).toBe(false)
    expect(config.items[2].ruleSources).toEqual(['keep'])
  })
})
