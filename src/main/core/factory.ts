import { copyFile, mkdir, readFile, stat } from 'fs/promises'
import vm from 'vm'
import { existsSync, writeFileSync } from 'fs'
import path from 'path'
import { isIP } from 'net'
import {
  getControledMihomoConfig,
  getProfileConfig,
  getProfile,
  getProfileItem,
  getOverride,
  getOverrideItem,
  getOverrideConfig,
  getAppConfig
} from '../config'
import {
  mihomoProfileWorkDir,
  mihomoWorkConfigPath,
  mihomoWorkDir,
  overridePath,
  rulePath
} from '../utils/dirs'
import { parse, stringify } from '../utils/yaml'
import { deepMerge } from '../utils/merge'
import { createLogger } from '../utils/logger'
import { decryptAgeContent } from '../utils/age'
import { DEFAULT_CONTROL_DNS, DEFAULT_CONTROL_SNIFF } from '../../shared/appConfig'
import { atomicWriteFile } from '../utils/safeFile'
import { normalizeCoreLogLevel } from './coreLog'
import { evaluateDnsOverrideGuard, type DnsOverrideGuardResult } from './dnsOverrideGuard'
import { applyProfileRuleSources } from './ruleMerge'

const factoryLogger = createLogger('Factory')
const SMART_OVERRIDE_ID = 'smart-core-override'

const BACKGROUND_REGENERATION_DEBOUNCE_MS = 150

let runtimeConfigStr: string = ''
let runtimeConfig: IMihomoConfig = {} as IMihomoConfig
let generationTail: Promise<void> = Promise.resolve()
let backgroundGenerationTimer: NodeJS.Timeout | null = null
let backgroundGenerationTicket = 0

function enqueueProfileGeneration<T>(task: () => Promise<T>): Promise<T> {
  const run = generationTail.then(task, task)
  generationTail = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

function clearBackgroundGenerationTimer(): void {
  if (backgroundGenerationTimer) {
    clearTimeout(backgroundGenerationTimer)
    backgroundGenerationTimer = null
  }
}

function enqueueBackgroundGeneration(ticket: number): void {
  void enqueueProfileGeneration(async () => {
    if (ticket !== backgroundGenerationTicket) return
    try {
      await generateProfileUnlocked()
    } catch (error) {
      factoryLogger.warn('Background profile regeneration failed', error)
    }
  })
}

interface GenerateProfileOptions {
  profileId?: string
  baseProfile?: IMihomoConfig
  ageSecretKey?: string
  profileOverrideIds?: string[]
  profileRuleSources?: string[]
  candidateSourceProfiles?: Record<string, IMihomoConfig>
  // 调用方已读取的全局 override id 集合：给出时不再自行读取，生成所用的集合与调用方记录的完全一致
  //（插件订阅校验用它把"参与校验的集合"绑定到校验本身）
  globalOverrideIds?: string[]
  outputPath?: string
  updateRuntimeConfig?: boolean
  // 仅在非分离的 'log' 启动模式下临时将写入磁盘的配置抬升到 info，以便捕获启动日志；
  // 热重载、配置 patch、分离启动等路径均保持用户的实际 log-level。
  ensureStartupLogLevel?: boolean
}

export interface GenerateProfileResult {
  profileId: string | undefined
  // 随本次配置成功应用后同步。
  dnsGuard: DnsOverrideGuardResult
  effectiveLogLevel: LogLevel
  startupLogLevelOverridden: boolean
}

export async function globalOverrideIdsNow(): Promise<string[]> {
  const { items = [] } = (await getOverrideConfig()) || {}
  return items.filter((item) => item.global).map((item) => item.id)
}

// 辅助函数：处理带偏移量的规则
function processRulesWithOffset(ruleStrings: string[], currentRules: string[], isAppend = false) {
  const normalRules: string[] = []
  const rules = [...currentRules]

  ruleStrings.forEach((ruleStr) => {
    const parts = ruleStr.split(',')
    const firstPartIsNumber =
      !isNaN(Number(parts[0])) && parts[0].trim() !== '' && parts.length >= 3

    if (firstPartIsNumber) {
      const offset = parseInt(parts[0])
      const rule = parts.slice(1).join(',')

      if (isAppend) {
        // 后置规则的插入位置计算
        const insertPosition = Math.max(0, rules.length - Math.min(offset, rules.length))
        rules.splice(insertPosition, 0, rule)
      } else {
        // 前置规则的插入位置计算
        const insertPosition = Math.min(offset, rules.length)
        rules.splice(insertPosition, 0, rule)
      }
    } else {
      normalRules.push(ruleStr)
    }
  })

  return { normalRules, insertRules: rules }
}

/**
 * 确保在启用特定条件（如 Smart 覆写）且启用了 TUN 模式时，将代理服务器的 IP 地址添加到路由排除列表中，以避免路由回环。
 * 该函数会遍历配置中的所有代理节点，提取出服务器的 IP 地址（支持 IPv4/IPv6），并将其转换为对应的 CIDR 格式（IPv4: /32, IPv6: /128）。
 *
 * @param profile 当前的 Mihomo 配置对象
 * @param enabled 是否需要执行排除逻辑（通常为是否启用了 Smart 核心覆写）
 * @returns 此次新添加到排除列表中的网段/IP 数组
 */
function ensureSmartProxyServerTunExclude(profile: IMihomoConfig, enabled: boolean): string[] {
  if (!enabled || profile.tun?.enable !== true || !Array.isArray(profile.proxies)) return []

  const routeExcludeAddress = Array.isArray(profile.tun['route-exclude-address'])
    ? [...profile.tun['route-exclude-address']]
    : []
  profile.tun['route-exclude-address'] = routeExcludeAddress

  const existing = new Set(routeExcludeAddress.map((address) => address.trim().toLowerCase()))
  const added: string[] = []

  for (const proxy of profile.proxies as unknown[]) {
    if (!proxy || typeof proxy !== 'object') continue

    const server = (proxy as Record<string, unknown>).server
    if (typeof server !== 'string' && typeof server !== 'number') continue

    const host = String(server)
      .trim()
      .replace(/^\[(.*)\]$/, '$1')
      .toLowerCase()
    const ipVersion = isIP(host)
    if (!ipVersion) continue

    const cidr = ipVersion === 4 ? `${host}/32` : `${host}/128`
    if (existing.has(host) || existing.has(cidr)) continue

    routeExcludeAddress.push(cidr)
    existing.add(cidr)
    added.push(cidr)
  }

  return added
}

/**
 * 合并 TUN 排除网段。受控配置里的 route-exclude-address 是界面上的「排除自定义网段」，默认是空数组，
 * 与订阅合并时会把订阅和覆写（如 `+route-exclude-address`）得到的列表整个替换掉。
 * 排除网段是叠加性质的，所以把两边合并去重，界面上的条目排在后面。
 */
function mergeTunRouteExcludeAddress(
  profileList: unknown,
  controledList: unknown
): string[] | undefined {
  if (!Array.isArray(profileList) && !Array.isArray(controledList)) return undefined

  const merged: string[] = []
  const existing = new Set<string>()
  for (const list of [profileList, controledList]) {
    if (!Array.isArray(list)) continue
    for (const address of list) {
      if (typeof address !== 'string') continue
      const key = address.trim().toLowerCase()
      if (!key || existing.has(key)) continue
      existing.add(key)
      merged.push(address)
    }
  }
  return merged
}

async function generateProfileUnlocked(
  pendingControledMihomoConfig?: Partial<IMihomoConfig>,
  options: GenerateProfileOptions = {}
): Promise<GenerateProfileResult> {
  // 第一阶段：并行读取互不依赖的配置（强制重读 profileConfig 完成后再进入第二阶段，保证缓存一致）。
  const [profileConfig, appConfig] = await Promise.all([getProfileConfig(true), getAppConfig()])
  const { current } = profileConfig
  const profileId = options.profileId ?? current
  // 第二阶段：仅依赖 profileId 的读取并行执行。
  const [currentProfileItem, baseProfile, overrideIds, fetchedControledMihomoConfig] =
    await Promise.all([
      getProfileItem(profileId),
      options.baseProfile ?? getProfile(profileId),
      getOrderedOverrideIds(profileId, options.profileOverrideIds, options.globalOverrideIds),
      getControledMihomoConfig()
    ])
  const ageSecretKey = options.ageSecretKey ?? currentProfileItem?.ageSecretKey ?? ''
  let controledMihomoConfig = pendingControledMihomoConfig ?? fetchedControledMihomoConfig
  const {
    diffWorkDir = false,
    controlDns: controlDnsSetting = DEFAULT_CONTROL_DNS,
    disableDnsOverrideGuard = false,
    controlSniff = DEFAULT_CONTROL_SNIFF,
    useNameserverPolicy
  } = appConfig
  // DNS 保护先于覆写和脚本处理，开关在内核应用成功后同步。
  const dnsGuard = evaluateDnsOverrideGuard(
    profileId ?? 'default',
    baseProfile,
    controlDnsSetting,
    options.updateRuntimeConfig !== false,
    !disableDnsOverrideGuard
  )
  const { controlDns } = dnsGuard
  const profileWithRuleSources = await applyProfileRuleSources(
    baseProfile,
    profileId,
    options.profileRuleSources ?? currentProfileItem?.ruleSources,
    applyRuleOverride,
    options.candidateSourceProfiles
  )
  const profileWithNormalOverride = await applyOverrides(
    profileWithRuleSources,
    overrideIds.normal,
    ageSecretKey
  )
  const profileWithRuleOverride = await applyRuleOverride(profileId, profileWithNormalOverride)
  const currentProfile = await applyOverrides(
    profileWithRuleOverride,
    overrideIds.smart,
    ageSecretKey
  )

  // 根据开关状态过滤控制配置
  controledMihomoConfig = { ...controledMihomoConfig }
  if (!controlDns) {
    delete controledMihomoConfig.dns
    delete controledMihomoConfig.hosts
  }
  if (!controlSniff) {
    delete controledMihomoConfig.sniffer
  }
  if (!useNameserverPolicy) {
    if (controledMihomoConfig.dns) {
      controledMihomoConfig.dns = { ...controledMihomoConfig.dns }
      delete controledMihomoConfig.dns['nameserver-policy']
    }
  }

  // 下面的合并会用受控配置的列表替换订阅和覆写得到的排除网段，先记下来
  const profileRouteExcludeAddress = currentProfile.tun?.['route-exclude-address']
  const profile = deepMerge(currentProfile, controledMihomoConfig)
  if (profile.tun) {
    const routeExcludeAddress = mergeTunRouteExcludeAddress(
      profileRouteExcludeAddress,
      profile.tun['route-exclude-address']
    )
    if (routeExcludeAddress) profile.tun['route-exclude-address'] = routeExcludeAddress
  }
  // 关闭 DNS 覆写时，如果最终配置没有启用的 DNS 配置，清空 dns-hijack 避免请求被劫持但无法处理
  if (!controlDns && profile.tun && !profile.dns?.enable) {
    profile.tun = { ...profile.tun, 'dns-hijack': [] }
  }
  // Smart Override JS 早于受控 TUN 配置合并执行；最终配置写出前再排除代理服务器 IP。
  const addedProxyServerRouteExcludes = ensureSmartProxyServerTunExclude(
    profile,
    overrideIds.smart.length > 0
  )
  if (addedProxyServerRouteExcludes.length > 0) {
    factoryLogger.info(
      'Added Smart Override proxy server TUN route excludes',
      addedProxyServerRouteExcludes
    )
  }
  // 删除空的局域网允许列表，避免局域网访问异常
  if (!profile['lan-allowed-ips']?.length) {
    delete profile['lan-allowed-ips']
  }
  // WebUI 仅在外部控制器启用时有效；关闭面板时不向 Mihomo 写入下载地址。
  const partialProfile = profile as Partial<IMihomoConfig>
  if (profile['external-controller'] === '') {
    delete partialProfile['external-controller']
    delete partialProfile['external-ui']
    delete partialProfile['external-ui-url']
    delete partialProfile['external-controller-cors']
  } else if (profile['external-ui'] === '') {
    delete partialProfile['external-ui']
    delete partialProfile['external-ui-url']
  }
  const effectiveLogLevel = normalizeCoreLogLevel(profile['log-level'])
  profile['log-level'] = effectiveLogLevel
  const nextRuntimeConfigStr = stringify(profile)
  const startupLogLevelOverridden =
    options.ensureStartupLogLevel === true && !['info', 'debug'].includes(effectiveLogLevel)
  // 日志解析启动检测需要基础日志；热重载、预览和 Gist 保留用户的实际配置。
  const coreConfigStr = startupLogLevelOverridden
    ? stringify({ ...profile, 'log-level': 'info' })
    : nextRuntimeConfigStr
  if (diffWorkDir && options.outputPath === undefined) {
    await prepareProfileWorkDir(profileId)
  }
  await atomicWriteFile(
    options.outputPath ??
      (diffWorkDir ? mihomoWorkConfigPath(profileId) : mihomoWorkConfigPath('work')),
    coreConfigStr
  )
  if (options.updateRuntimeConfig !== false) {
    runtimeConfig = profile
    runtimeConfigStr = nextRuntimeConfigStr
  }
  return { profileId, dnsGuard, effectiveLogLevel, startupLogLevelOverridden }
}

export function generateProfile(
  pendingControledMihomoConfig?: Partial<IMihomoConfig>,
  options: GenerateProfileOptions = {}
): Promise<GenerateProfileResult> {
  if (options.outputPath === undefined && options.updateRuntimeConfig !== false) {
    backgroundGenerationTicket++
    clearBackgroundGenerationTimer()
    return enqueueProfileGeneration(() =>
      generateProfileUnlocked(pendingControledMihomoConfig, options)
    )
  }
  return generateProfileUnlocked(pendingControledMihomoConfig, options)
}

export function scheduleProfileRegeneration(): void {
  const ticket = ++backgroundGenerationTicket
  clearBackgroundGenerationTimer()
  backgroundGenerationTimer = setTimeout(() => {
    backgroundGenerationTimer = null
    enqueueBackgroundGeneration(ticket)
  }, BACKGROUND_REGENERATION_DEBOUNCE_MS)
  backgroundGenerationTimer.unref?.()
}

async function applyRuleOverride(
  current: string | undefined,
  profile: IMihomoConfig
): Promise<IMihomoConfig> {
  try {
    const ruleFilePath = rulePath(current || 'default')
    if (!existsSync(ruleFilePath)) {
      return profile
    }

    const ruleFileContent = await readFile(ruleFilePath, 'utf-8')
    const ruleData = parse(ruleFileContent) as {
      prepend?: string[]
      append?: string[]
      delete?: string[]
    } | null

    if (!ruleData || typeof ruleData !== 'object') {
      return profile
    }

    if (!profile.rules) {
      profile.rules = [] as unknown as []
    }

    let rules = [...profile.rules] as unknown as string[]

    if (ruleData.prepend?.length) {
      const { normalRules: prependRules, insertRules } = processRulesWithOffset(
        ruleData.prepend,
        rules
      )
      rules = [...prependRules, ...insertRules]
    }

    if (ruleData.append?.length) {
      const { normalRules: appendRules, insertRules } = processRulesWithOffset(
        ruleData.append,
        rules,
        true
      )
      rules = [...insertRules, ...appendRules]
    }

    if (ruleData.delete?.length) {
      const deleteSet = new Set(ruleData.delete)
      rules = rules.filter((rule) => {
        const ruleStr = Array.isArray(rule) ? rule.join(',') : rule
        return !deleteSet.has(ruleStr)
      })
    }

    profile.rules = rules as unknown as []
    return profile
  } catch (error) {
    factoryLogger.error('Failed to read or apply rule file', error)
    return profile
  }
}

async function prepareProfileWorkDir(current: string | undefined): Promise<void> {
  if (!existsSync(mihomoProfileWorkDir(current))) {
    await mkdir(mihomoProfileWorkDir(current), { recursive: true })
  }

  const isSourceNewer = async (sourcePath: string, targetPath: string): Promise<boolean> => {
    try {
      const [sourceStats, targetStats] = await Promise.all([stat(sourcePath), stat(targetPath)])
      return sourceStats.mtime > targetStats.mtime
    } catch {
      return true
    }
  }

  const copy = async (file: string): Promise<void> => {
    const targetPath = path.join(mihomoProfileWorkDir(current), file)
    const sourcePath = path.join(mihomoWorkDir(), file)
    if (!existsSync(sourcePath)) return
    // 复制条件：目标不存在 或 源文件更新
    const shouldCopy = !existsSync(targetPath) || (await isSourceNewer(sourcePath, targetPath))
    if (shouldCopy) {
      await copyFile(sourcePath, targetPath)
    }
  }
  await Promise.all([
    copy('country.mmdb'),
    copy('geoip.metadb'),
    copy('geoip.dat'),
    copy('geosite.dat'),
    copy('ASN.mmdb'),
    copy('BundleMRS.7z'),
    copy('Model.bin')
  ])
}

async function getOrderedOverrideIds(
  current: string | undefined,
  profileOverrideIds?: string[],
  globalOverrideIds?: string[]
): Promise<{
  normal: string[]
  smart: string[]
}> {
  const globalOverride = globalOverrideIds ?? (await globalOverrideIdsNow())
  const override = profileOverrideIds ?? (await getProfileItem(current))?.override ?? []
  const orderedOverrideIds = [...new Set(globalOverride.concat(override))]

  return {
    normal: orderedOverrideIds.filter((id) => id !== SMART_OVERRIDE_ID),
    smart: orderedOverrideIds.filter((id) => id === SMART_OVERRIDE_ID)
  }
}

async function applyOverrides(
  profile: IMihomoConfig,
  overrideIds: string[],
  ageSecretKey: string
): Promise<IMihomoConfig> {
  for (const ov of overrideIds) {
    const item = await getOverrideItem(ov)
    const content = await getOverride(ov, item?.ext || 'js')
    switch (item?.ext) {
      case 'js':
        profile = runOverrideScript(profile, content, item)
        break
      case 'yaml': {
        const decryptedContent = await decryptAgeContent(content, ageSecretKey, `override "${ov}"`)
        let patch = parse(decryptedContent) || {}
        if (typeof patch !== 'object') patch = {}
        profile = deepMerge(profile, patch, true)
        break
      }
    }
  }
  return profile
}

function runOverrideScript(
  profile: IMihomoConfig,
  script: string,
  item: IOverrideItem
): IMihomoConfig {
  const log = (type: string, data: string, flag = 'a'): void => {
    writeFileSync(overridePath(item.id, 'log'), `[${type}] ${data}\n`, {
      encoding: 'utf-8',
      flag
    })
  }
  try {
    const ctx = {
      console: Object.freeze({
        log(data: never) {
          log('log', JSON.stringify(data))
        },
        info(data: never) {
          log('info', JSON.stringify(data))
        },
        error(data: never) {
          log('error', JSON.stringify(data))
        },
        debug(data: never) {
          log('debug', JSON.stringify(data))
        }
      })
    }
    vm.createContext(ctx)
    // 脚本末尾没有换行或最后一行是 // 注释时，同一行的 main(...) 会失效，所以先换行再加分号
    const code = `${script}\n;main(${JSON.stringify(profile)})`
    log('info', '开始执行脚本', 'w')
    const newProfile = vm.runInContext(code, ctx)
    if (typeof newProfile !== 'object') {
      throw new Error('脚本返回值必须是对象')
    }
    log('info', '脚本执行成功')
    return newProfile
  } catch (e) {
    log('exception', `脚本执行失败：${e}`)
    return profile
  }
}

export async function getRuntimeConfigStr(): Promise<string> {
  if (backgroundGenerationTimer) {
    const ticket = backgroundGenerationTicket
    clearBackgroundGenerationTimer()
    enqueueBackgroundGeneration(ticket)
  }
  await generationTail
  return runtimeConfigStr
}

export async function getRuntimeConfig(): Promise<IMihomoConfig> {
  return runtimeConfig
}
