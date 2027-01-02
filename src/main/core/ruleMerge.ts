import { LOCAL_BUILTIN_OUTBOUNDS } from '../../shared/local-config'
import { parseLocalRule, ruleSetNames } from '../../shared/local-rules'
import { getProfile, getProfileConfig } from '../config'
import { createLogger } from '../utils/logger'

export const SELF_RULE_SOURCE = '__self__'

const ruleMergeLogger = createLogger('RuleMerge')

type PlainObject = Record<string, unknown>

function isPlainObject(value: unknown): value is PlainObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function toStringRules(rawRules: unknown): string[] {
  if (!Array.isArray(rawRules)) return []
  const list: string[] = []
  for (const entry of rawRules) {
    if (typeof entry === 'string') {
      const trimmed = entry.trim()
      if (trimmed) list.push(trimmed)
    } else if (Array.isArray(entry)) {
      const joined = entry.join(',').trim()
      if (joined) list.push(joined)
    }
  }
  return list
}

export function isMatchRule(rule: string): boolean {
  return /^MATCH(?:\s*,|$)/i.test(rule.trim())
}

export function hasProxyPayload(parsed: unknown): boolean {
  if (!isPlainObject(parsed)) return false
  if (Array.isArray(parsed.proxies) && parsed.proxies.length > 0) return true
  if (Array.isArray(parsed['proxy-groups']) && parsed['proxy-groups'].length > 0) return true
  const providers = parsed['proxy-providers']
  return isPlainObject(providers) && Object.keys(providers).length > 0
}

export function hasRulePayload(parsed: unknown): boolean {
  if (!isPlainObject(parsed)) return false
  if (Array.isArray(parsed.rules) && toStringRules(parsed.rules).length > 0) return true
  const ruleProviders = parsed['rule-providers']
  return isPlainObject(ruleProviders) && Object.keys(ruleProviders).length > 0
}

/**
 * 判断某配置是否允许作为“无节点纯规则配置”拉取与校验：
 * 1. 系统必须已存在主配置，且该配置不能是当前激活的主配置 current；
 * 2. 若该配置此前已落盘且原本包含节点/策略组，则刷新时不得退化为无节点配置（防止机场故障返回残缺内容冲掉可用节点）。
 */
export async function canAllowRuleOnlyProfile(profileId: string | undefined): Promise<boolean> {
  const config = await getProfileConfig()
  if (!config?.current) return false
  if (profileId && config.current === profileId) return false
  if (!profileId) return true

  const existingItem = config.items?.find((item) => item.id === profileId)
  if (!existingItem) return true

  try {
    const previousProfile = await getProfile(profileId)
    if (hasProxyPayload(previousProfile)) return false
  } catch {
    // 旧文件不存在或无法解析时允许按新规则配置校验
  }
  return true
}

export function prepareRuleOnlyValidationBase(
  baseProfile: IMihomoConfig,
  allowRuleOnly = true
): IMihomoConfig {
  if (!allowRuleOnly) return baseProfile
  const raw = baseProfile as unknown as PlainObject
  if (hasProxyPayload(raw) || !hasRulePayload(raw)) {
    return baseProfile
  }

  const builtin = new Set<string>([...LOCAL_BUILTIN_OUTBOUNDS, 'GLOBAL'])
  const referencedGroups = new Set<string>()
  const collectTargets = (rules: string[]): void => {
    for (const rule of rules) {
      const { type, target } = parseLocalRule(rule)
      if (!target || type === 'SUB-RULE') continue
      if (!builtin.has(target)) referencedGroups.add(target)
    }
  }

  collectTargets(toStringRules(raw.rules))
  if (isPlainObject(raw['sub-rules'])) {
    for (const subList of Object.values(raw['sub-rules'])) {
      collectTargets(toStringRules(subList))
    }
  }

  return {
    ...raw,
    proxies: [],
    'proxy-groups': [...referencedGroups].map((name) => ({
      name,
      type: 'select',
      proxies: ['DIRECT']
    }))
  } as unknown as IMihomoConfig
}

export function normalizeRuleSources(
  sources: unknown,
  validIds?: ReadonlySet<string>,
  ownerProfileId?: string
): string[] {
  if (!Array.isArray(sources)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const entry of sources) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (!trimmed) continue
    const id = trimmed === SELF_RULE_SOURCE ? (ownerProfileId ?? SELF_RULE_SOURCE) : trimmed
    if (id === SELF_RULE_SOURCE && ownerProfileId === undefined && validIds) continue
    if (seen.has(id)) continue
    if (validIds && !validIds.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  if (ownerProfileId && result.length === 1 && result[0] === ownerProfileId) {
    return []
  }
  return result
}

/**
 * 按指定顺序依次合并多个配置的 rules 批次；
 * 自动跳过非末尾有效批次中的 MATCH 兜底规则防止截断后续规则，若末尾批次不含 MATCH 则保留最后一条 MATCH 兜底。
 */
export function mergeOrderedRuleBatches(batches: string[][]): string[] {
  let lastNonEmptyIndex = -1
  for (let i = batches.length - 1; i >= 0; i--) {
    if (batches[i].length > 0) {
      lastNonEmptyIndex = i
      break
    }
  }
  if (lastNonEmptyIndex === -1) return []

  const merged: string[] = []
  let fallbackMatch: string | undefined
  let hasFinalMatch = false

  for (let i = 0; i <= lastNonEmptyIndex; i++) {
    const isLastBatch = i === lastNonEmptyIndex
    for (const rule of batches[i]) {
      if (isMatchRule(rule)) {
        if (isLastBatch) {
          hasFinalMatch = true
          merged.push(rule)
        } else {
          fallbackMatch = rule
        }
        continue
      }
      merged.push(rule)
    }
  }

  if (!hasFinalMatch && fallbackMatch) {
    merged.push(fallbackMatch)
  }

  return merged
}

function collectReferencedRuleDeps(
  mergedRules: string[],
  baseSubRules: PlainObject,
  candidateSubRules: PlainObject
): { subRuleNames: Set<string>; ruleProviderNames: Set<string> } {
  const subRuleNames = new Set<string>()
  const ruleProviderNames = new Set<string>()
  const subRuleQueue: string[] = []

  const scanRuleList = (rules: string[]): void => {
    for (const rule of rules) {
      for (const providerName of ruleSetNames(rule)) {
        if (providerName) ruleProviderNames.add(providerName)
      }
      const { type, target } = parseLocalRule(rule)
      if (type === 'SUB-RULE' && target && !subRuleNames.has(target)) {
        subRuleNames.add(target)
        subRuleQueue.push(target)
      }
    }
  }

  scanRuleList(mergedRules)
  while (subRuleQueue.length > 0) {
    const subName = subRuleQueue.shift() as string
    const definition = Object.hasOwn(baseSubRules, subName)
      ? baseSubRules[subName]
      : candidateSubRules[subName]
    if (Array.isArray(definition)) {
      scanRuleList(toStringRules(definition))
    }
  }

  return { subRuleNames, ruleProviderNames }
}

export function shouldReloadForProfileChange(
  changedProfileId: string,
  config: Pick<IProfileConfig, 'current' | 'items'>
): boolean {
  const { current, items = [] } = config
  if (!current) return false
  if (changedProfileId === current) return true
  const currentItem = items.find((item) => item.id === current)
  return Boolean(currentItem?.ruleSources?.includes(changedProfileId))
}

export function pruneDeletedRuleSource(
  items: IProfileItem[] | undefined,
  deletedId: string
): boolean {
  if (!Array.isArray(items)) return false
  let changed = false
  for (const entry of items) {
    if (!Array.isArray(entry.ruleSources) || !entry.ruleSources.includes(deletedId)) continue
    const next = entry.ruleSources.filter((id) => id !== deletedId)
    if (next.length > 0 && !(next.length === 1 && next[0] === entry.id)) {
      entry.ruleSources = next
    } else {
      delete entry.ruleSources
    }
    changed = true
  }
  return changed
}

export async function applyProfileRuleSources(
  baseProfile: IMihomoConfig,
  profileId: string | undefined,
  requestedSources: string[] | undefined,
  applySourceRuleOverride?: (id: string, profile: IMihomoConfig) => Promise<IMihomoConfig>,
  candidateSourceProfiles?: Record<string, IMihomoConfig>
): Promise<IMihomoConfig> {
  const candidateIds = normalizeRuleSources(requestedSources, undefined, profileId)
  if (candidateIds.length === 0) return baseProfile

  const { items = [] } = (await getProfileConfig()) || {}
  const validIds = new Set(items.map((item) => item.id))
  if (profileId) validIds.add(profileId)
  if (candidateSourceProfiles) {
    for (const key of Object.keys(candidateSourceProfiles)) validIds.add(key)
  }
  const sourceIds = candidateIds.filter((id) => validIds.has(id))
  if (sourceIds.length === 0) return baseProfile
  if (sourceIds.length === 1 && sourceIds[0] === profileId) return baseProfile

  const rawBase = baseProfile as unknown as PlainObject
  const baseRuleProviders: PlainObject = isPlainObject(rawBase['rule-providers'])
    ? rawBase['rule-providers']
    : {}
  const baseSubRules: PlainObject = isPlainObject(rawBase['sub-rules']) ? rawBase['sub-rules'] : {}
  const candidateRuleProviders: PlainObject = {}
  const candidateSubRules: PlainObject = {}
  const batches: string[][] = []

  for (const sourceId of sourceIds) {
    if (profileId && sourceId === profileId) {
      batches.push(toStringRules(baseProfile.rules))
      continue
    }
    try {
      const loaded = candidateSourceProfiles?.[sourceId]
        ? structuredClone(candidateSourceProfiles[sourceId])
        : await getProfile(sourceId)
      const sourceProfile = applySourceRuleOverride
        ? await applySourceRuleOverride(sourceId, loaded)
        : loaded
      batches.push(toStringRules(sourceProfile?.rules))

      const rawSource = sourceProfile as unknown as PlainObject
      const sourceProviders = rawSource?.['rule-providers']
      if (isPlainObject(sourceProviders)) {
        for (const [key, val] of Object.entries(sourceProviders)) {
          if (!Object.hasOwn(candidateRuleProviders, key)) {
            candidateRuleProviders[key] = val
          }
        }
      }
      const sourceSubRules = rawSource?.['sub-rules']
      if (isPlainObject(sourceSubRules)) {
        for (const [key, val] of Object.entries(sourceSubRules)) {
          if (!Object.hasOwn(candidateSubRules, key)) {
            candidateSubRules[key] = val
          }
        }
      }
    } catch (error) {
      ruleMergeLogger.warn(`Failed to load rule source profile "${sourceId}"`, error)
    }
  }

  if (batches.length === 0) return baseProfile

  const mergedRules = mergeOrderedRuleBatches(batches)
  const { subRuleNames, ruleProviderNames } = collectReferencedRuleDeps(
    mergedRules,
    baseSubRules,
    candidateSubRules
  )

  const mergedRuleProviders: PlainObject = { ...baseRuleProviders }
  let addedRuleProvider = false
  for (const name of ruleProviderNames) {
    if (!Object.hasOwn(mergedRuleProviders, name) && Object.hasOwn(candidateRuleProviders, name)) {
      mergedRuleProviders[name] = candidateRuleProviders[name]
      addedRuleProvider = true
    }
  }

  const mergedSubRules: PlainObject = { ...baseSubRules }
  let addedSubRule = false
  for (const name of subRuleNames) {
    if (!Object.hasOwn(mergedSubRules, name) && Object.hasOwn(candidateSubRules, name)) {
      mergedSubRules[name] = candidateSubRules[name]
      addedSubRule = true
    }
  }

  const nextProfile: PlainObject = {
    ...rawBase,
    rules: mergedRules
  }
  if (addedRuleProvider) {
    nextProfile['rule-providers'] = mergedRuleProviders
  }
  if (addedSubRule) {
    nextProfile['sub-rules'] = mergedSubRules
  }
  return nextProfile as unknown as IMihomoConfig
}
