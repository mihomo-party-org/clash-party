import { execFile } from 'child_process'
import { existsSync, readdirSync, readFileSync } from 'fs'
import { networkInterfaces } from 'os'
import { ipcMain } from 'electron'
import iconv from 'iconv-lite'
import { DEFAULT_CONTROL_DNS } from '../../shared/appConfig'
import {
  getAppConfig,
  getControledMihomoConfig,
  patchAppConfig,
  patchControledMihomoConfig
} from '../config'
import { changeCurrentProfile, getProfileConfig } from '../config/profile'
import { patchMihomoConfig } from '../core/mihomoApi'
import { mainWindow } from '../window'
import { updateTrayIcon } from '../resolve/tray'
import { createLogger } from '../utils/logger'

const ssidLogger = createLogger('SSID')

const COMMAND_TIMEOUT_MS = 3000
const IWCTL_TIMEOUT_MS = 800
const POLL_INTERVAL_MS = 15000
const UNKNOWN_SSID_RETRY_INTERVAL_MS = 300000
const SSID_SWITCH_RETRY_DELAY_MS = 15000
const MAX_SSID_SWITCH_RETRIES = 6

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })
const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[a-zA-Z]`, 'g')
const VIRTUAL_IFACE_RE = /^(?:mihomo|meta|clash|utun\d*|tun\d*)$/i

let windowsEncoding: string | undefined
let macWifiDevice: string | undefined

// null 表示尚未完成首次检查（区分首次有线网络 undefined，确保重启后能恢复暂停前的规则模式）
let lastSSID: string | undefined | null = null
let profileBeforeSSIDSwitch: string | undefined
let lastNetworkFingerprint: string | undefined
let lastConfigKey: string | undefined
let lastSSIDProbeAt = 0

let ssidCheckInterval: NodeJS.Timeout | null = null
let ssidRetryTimer: NodeJS.Timeout | null = null
let ssidRetryCount = 0
let ssidRetryPending = false
let activeCheckPromise: Promise<void> | null = null
let ssidCheckAgain = false
let sessionId = 0

function execProbe(
  file: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  timeout = COMMAND_TIMEOUT_MS
): Promise<{ ok: boolean; stdout: Buffer }> {
  return new Promise((resolve) => {
    execFile(file, args, { encoding: 'buffer', windowsHide: true, timeout, env }, (err, out) => {
      const buf = Buffer.isBuffer(out) ? out : Buffer.from(out ?? '')
      resolve({ ok: !err, stdout: err ? Buffer.alloc(0) : buf })
    })
  })
}

async function runCommand(
  file: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  timeout?: number
): Promise<string> {
  return (await execProbe(file, args, env, timeout)).stdout.toString('utf8')
}

async function getWindowsSSID(): Promise<string | undefined> {
  const { stdout } = await execProbe('netsh', ['wlan', 'show', 'interfaces'])
  if (stdout.length === 0) return undefined

  let text: string
  try {
    text = UTF8_DECODER.decode(stdout)
  } catch {
    if (!windowsEncoding) {
      const reg = await runCommand('reg', [
        'query',
        'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage',
        '/v',
        'OEMCP'
      ])
      const oemcp = reg.match(/\bREG_SZ\s+(\d+)/)?.[1]
      if (oemcp) {
        const cp = `cp${oemcp}`
        windowsEncoding = iconv.encodingExists(cp) ? cp : 'utf8'
      }
    }
    text = iconv.decode(stdout, windowsEncoding ?? 'utf8')
  }

  return text.match(/^[ \t]*SSID[ \t]*:[ \t]*(\S[^\r\n]*)$/m)?.[1]?.trimEnd()
}

interface SSIDProbe {
  ssid?: string
  redacted?: boolean
}

async function getMacosSSID(): Promise<SSIDProbe> {
  if (!macWifiDevice) {
    const ports = await runCommand('networksetup', ['-listallhardwareports'])
    macWifiDevice = ports.match(
      /^[ \t]*Hardware Port:[ \t]*(?:Wi-Fi|AirPort)[ \t]*\r?\n[ \t]*Device:[ \t]*(\S+)/im
    )?.[1]
    if (!macWifiDevice) return {}
  }

  const summary = await runCommand('ipconfig', ['getsummary', macWifiDevice])
  if (summary) {
    const link = summary.match(/^[ \t]*LinkStatusActive[ \t]*:[ \t]*(\S+)/m)?.[1]
    if (link?.toUpperCase() === 'FALSE') return {}
    const ssid = summary.match(/^[ \t]*SSID[ \t]*:[ \t]*(\S[^\r\n]*?)[ \t]*$/m)?.[1]
    if (ssid) return ssid.toLowerCase() === '<redacted>' ? { redacted: true } : { ssid }
  }

  // macOS 13 及更早版本的 ipconfig getsummary 不含 SSID 字段，回退查询 networksetup
  const out = await runCommand('networksetup', ['-getairportnetwork', macWifiDevice])
  if (!summary && !out) macWifiDevice = undefined
  const ssid = out.match(/^Current (?:Wi-Fi|AirPort) Network:[ \t]*(\S[^\r\n]*?)[ \t]*$/im)?.[1]
  if (!ssid) return {}
  return ssid.toLowerCase() === '<redacted>' ? { redacted: true } : { ssid }
}

function decodeHexEscapes(raw: string): string {
  return raw.replace(/(?:\\x[0-9a-fA-F]{2})+/g, (seq) =>
    Buffer.from(seq.replace(/\\x/g, ''), 'hex').toString('utf8')
  )
}

function getActiveLinuxWifiInterfaces(): { name: string; nl80211: boolean }[] {
  try {
    return readdirSync('/sys/class/net').flatMap((name) => {
      const dir = `/sys/class/net/${name}`
      const nl80211 = existsSync(`${dir}/phy80211`)
      if (!nl80211 && !existsSync(`${dir}/wireless`)) return []
      try {
        const state = readFileSync(`${dir}/operstate`, 'utf8').trim()
        return state !== 'down' && state !== 'dormant' ? [{ name, nl80211 }] : []
      } catch {
        return []
      }
    })
  } catch {
    return []
  }
}

function buildLinuxProbeEnv(): NodeJS.ProcessEnv {
  const { LC_ALL: lcAll, ...rest } = process.env
  const ctype = process.env.LC_CTYPE || lcAll || process.env.LANG || ''
  return {
    ...rest,
    PATH: [process.env.PATH, '/usr/sbin', '/sbin'].filter(Boolean).join(':'),
    LC_CTYPE: /utf-?8/i.test(ctype) ? ctype : 'C.UTF-8',
    LC_MESSAGES: 'C',
    LANGUAGE: 'C'
  }
}

async function getLinuxSSID(): Promise<string | undefined> {
  const ifaces = getActiveLinuxWifiInterfaces()
  if (ifaces.length === 0) return undefined

  const env = buildLinuxProbeEnv()

  // 1. 内核 nl80211：无视 locale、支持隐藏网络，且对本机 AP 热点输出 Not connected.
  let allNl80211Checked = true
  for (const { name, nl80211 } of ifaces) {
    if (!nl80211) {
      allNl80211Checked = false
      continue
    }
    const { ok, stdout } = await execProbe('iw', ['dev', name, 'link'], env)
    const text = stdout.toString('utf8')
    const raw = text.match(/^[ \t]*SSID:[ \t]*([^\r\n]*)$/m)?.[1]
    const ssid = raw ? decodeHexEscapes(raw).replace(/\0/g, '') : ''
    if (ssid.trim()) return ssid
    if (!ok || /^Connected to /m.test(text)) allNl80211Checked = false
  }
  if (allNl80211Checked) return undefined

  // 2. NetworkManager 活跃连接配置：兜底未安装 iw 的环境与隐藏 SSID，并排除 ap/adhoc
  const activeCons = await runCommand(
    'nmcli',
    ['-c', 'no', '-t', '-f', 'TYPE,STATE,UUID', 'connection', 'show', '--active'],
    env
  )
  for (const line of activeCons.split(/\r?\n/)) {
    const uuid = line.match(/^802-11-wireless:activated:(.+)$/)?.[1]
    if (!uuid) continue
    const detail = await runCommand(
      'nmcli',
      [
        '-c',
        'no',
        '-m',
        'multiline',
        '-t',
        '-f',
        '802-11-wireless.mode,802-11-wireless.ssid',
        'connection',
        'show',
        'uuid',
        uuid
      ],
      env
    )
    const mode = detail.match(/^802-11-wireless\.mode:(.*)$/m)?.[1]?.trim()
    const ssid = detail.match(/^802-11-wireless\.ssid:([^\r\n]+)$/m)?.[1]
    if (mode !== 'ap' && mode !== 'adhoc' && ssid?.trim()) return ssid
  }

  // 3. 纯 iwd 环境（未安装 iw 与 nmcli）：短超时避免 iwd 未启动时阻塞
  for (const { name } of ifaces) {
    const showOut = await runCommand('iwctl', ['station', name, 'show'], env, IWCTL_TIMEOUT_MS)
    const ssid = showOut
      .replace(ANSI_ESCAPE_RE, '')
      .match(/^[ \t]*Connected network[ \t]+(\S[^\r\n]*?)[ \t]*$/im)?.[1]
    if (ssid) return ssid
  }

  return undefined
}

async function probeCurrentSSID(): Promise<SSIDProbe> {
  if (process.platform === 'win32') return { ssid: await getWindowsSSID() }
  if (process.platform === 'linux') return { ssid: await getLinuxSSID() }
  if (process.platform === 'darwin') return getMacosSSID()
  return {}
}

export async function getCurrentSSID(): Promise<string | undefined> {
  return (await probeCurrentSSID()).ssid
}

// 用物理网卡地址指纹跳过未变化时的轮询（避免 Win11 netsh 触发定位图标闪烁），并忽略 TUN 虚拟网卡抖动
function networkFingerprint(): string {
  const interfaces = networkInterfaces()
  return Object.keys(interfaces)
    .filter((name) => !VIRTUAL_IFACE_RE.test(name))
    .sort()
    .map((name) => {
      const addresses = (interfaces[name] ?? [])
        .map((addr) => `${addr.address}/${addr.mac}`)
        .sort()
        .join(',')
      return `${name}=${addresses}`
    })
    .join(';')
}

function clearSSIDRetry(): void {
  if (ssidRetryTimer) {
    clearTimeout(ssidRetryTimer)
    ssidRetryTimer = null
  }
  ssidRetryPending = false
  ssidRetryCount = 0
}

function scheduleSSIDRetry(): void {
  if (ssidRetryTimer) clearTimeout(ssidRetryTimer)
  ssidRetryTimer = setTimeout(() => {
    ssidRetryTimer = null
    ssidRetryPending = true
    void handleSSIDChange()
  }, SSID_SWITCH_RETRY_DELAY_MS)
}

async function notifyModeChanged(): Promise<void> {
  mainWindow?.webContents.send('controledMihomoConfigUpdated')
  mainWindow?.webContents.send('appConfigUpdated')
  ipcMain.emit('updateTrayMenu')
  await updateTrayIcon()
}

async function applySSIDProfile(
  session: number,
  currentSSID: string | undefined,
  ssidProfileMap: Record<string, string>,
  ssidProfileRestore: boolean
): Promise<void> {
  const targetId =
    currentSSID && Object.hasOwn(ssidProfileMap, currentSSID)
      ? ssidProfileMap[currentSSID]
      : undefined
  if (targetId) {
    const { current, items } = await getProfileConfig()
    if (session !== sessionId || current === targetId) return
    if (!items.some((item) => item.id === targetId)) {
      ssidLogger.warn(`SSID profile map references missing profile ${targetId}`)
      return
    }
    await changeCurrentProfile(targetId)
    if (session !== sessionId) return
    profileBeforeSSIDSwitch ??= current
    mainWindow?.webContents.send('profileConfigUpdated')
    ssidLogger.info(`Auto-switched to profile ${targetId} for SSID ${currentSSID}`)
    return
  }

  if (!ssidProfileRestore || profileBeforeSSIDSwitch === undefined) {
    profileBeforeSSIDSwitch = undefined
    return
  }
  const restoreId = profileBeforeSSIDSwitch
  const { current, items } = await getProfileConfig()
  if (session !== sessionId) return
  if (restoreId && items.some((item) => item.id === restoreId) && current !== restoreId) {
    await changeCurrentProfile(restoreId)
    if (session !== sessionId) return
    mainWindow?.webContents.send('profileConfigUpdated')
    ssidLogger.info(`Restored profile to ${restoreId} after leaving mapped SSID`)
  }
  profileBeforeSSIDSwitch = undefined
}

function handleSSIDChange(): Promise<void> {
  if (activeCheckPromise) {
    ssidCheckAgain = true
    return activeCheckPromise
  }
  activeCheckPromise = (async () => {
    try {
      do {
        ssidCheckAgain = false
        await checkSSID(sessionId)
      } while (ssidCheckAgain)
    } finally {
      activeCheckPromise = null
    }
  })()
  return activeCheckPromise
}

async function checkSSID(session: number): Promise<void> {
  try {
    const appConfig = await getAppConfig()
    if (session !== sessionId) return

    const {
      pauseSSID = [],
      disableDnsOnPauseSSID = false,
      controlDns = DEFAULT_CONTROL_DNS,
      controlDnsBeforePause,
      ssidProfileMap = {},
      ssidProfileRestore = false
    } = appConfig
    let { pausedBySSID = false } = appConfig

    if (pauseSSID.length === 0 && pausedBySSID) {
      await patchAppConfig({ pausedBySSID: undefined })
      pausedBySSID = false
      if (session !== sessionId) return
    }

    const hasProfileRules = Object.keys(ssidProfileMap).length > 0
    if (!hasProfileRules) profileBeforeSSIDSwitch = undefined
    const hasRules = pauseSSID.length > 0 || hasProfileRules
    const configKey = hasRules ? JSON.stringify([pauseSSID, ssidProfileMap]) : undefined
    if (configKey !== lastConfigKey) {
      lastConfigKey = configKey
      lastNetworkFingerprint = undefined
      lastSSID = null
      clearSSIDRetry()
    }
    if (!hasRules) return

    const fingerprint = networkFingerprint()
    const now = Date.now()
    const retrying = ssidRetryPending
    ssidRetryPending = false

    if (
      !retrying &&
      fingerprint === lastNetworkFingerprint &&
      (typeof lastSSID === 'string' ||
        ssidRetryCount >= MAX_SSID_SWITCH_RETRIES ||
        now - lastSSIDProbeAt < UNKNOWN_SSID_RETRY_INTERVAL_MS)
    ) {
      return
    }
    if (fingerprint !== lastNetworkFingerprint) clearSSIDRetry()
    lastNetworkFingerprint = fingerprint
    lastSSIDProbeAt = now

    const probe = await probeCurrentSSID()
    if (session !== sessionId) return
    if (probe.redacted) {
      ssidLogger.warn('Wi-Fi SSID is redacted by the OS; keeping current mode and pause state')
      clearSSIDRetry()
      ssidRetryCount = MAX_SSID_SWITCH_RETRIES
      return
    }
    const currentSSID = probe.ssid
    if (currentSSID === lastSSID) return

    const onPauseSSID = currentSSID !== undefined && pauseSSID.includes(currentSSID)
    const wasPaused = pausedBySSID || Boolean(lastSSID && pauseSSID.includes(lastSSID))

    try {
      if (onPauseSSID) {
        const appPatch: Partial<IAppConfig> = { pausedBySSID: true }
        if (disableDnsOnPauseSSID && controlDnsBeforePause === undefined) {
          appPatch.controlDnsBeforePause = controlDns
          appPatch.controlDns = false
        }
        await patchAppConfig(appPatch)
        await patchControledMihomoConfig({ mode: 'direct' })
        await patchMihomoConfig({ mode: 'direct' })
      } else if (wasPaused) {
        const { mode } = await getControledMihomoConfig()
        if (mode === 'direct') {
          await patchControledMihomoConfig({ mode: 'rule' })
        }
        if (mode === 'direct' || mode === 'rule') {
          await patchMihomoConfig({ mode: 'rule' })
        }
        const appPatch: Partial<IAppConfig> = { pausedBySSID: undefined }
        if (mode !== 'direct' && controlDnsBeforePause !== undefined) {
          appPatch.controlDns = controlDnsBeforePause
          appPatch.controlDnsBeforePause = undefined
        }
        await patchAppConfig(appPatch)
      }

      if (session !== sessionId) return
      if (onPauseSSID || wasPaused) {
        await notifyModeChanged()
        if (session !== sessionId) return
      }

      if (!onPauseSSID) {
        await applySSIDProfile(session, currentSSID, ssidProfileMap, ssidProfileRestore)
        if (session !== sessionId) return
      }
    } catch (error) {
      if (session !== sessionId) return
      lastSSID = null
      if (ssidRetryCount < MAX_SSID_SWITCH_RETRIES) {
        ssidRetryCount++
        ssidLogger.warn(
          `Failed to apply SSID change, retry ${ssidRetryCount}/${MAX_SSID_SWITCH_RETRIES}`,
          error
        )
        scheduleSSIDRetry()
      } else {
        ssidLogger.warn('Failed to apply SSID change, waiting for a network change', error)
      }
      return
    }

    clearSSIDRetry()
    lastSSID = currentSSID
  } catch {
    // ignore
  }
}

export async function startSSIDCheck(): Promise<void> {
  stopSSIDCheck()
  const session = sessionId
  await handleSSIDChange()
  if (session !== sessionId) return
  ssidCheckInterval = setInterval(() => {
    void handleSSIDChange()
  }, POLL_INTERVAL_MS)
}

export function stopSSIDCheck(): void {
  sessionId++
  ssidCheckAgain = false
  windowsEncoding = undefined
  macWifiDevice = undefined
  lastSSID = null
  profileBeforeSSIDSwitch = undefined
  lastNetworkFingerprint = undefined
  lastConfigKey = undefined
  lastSSIDProbeAt = 0
  clearSSIDRetry()
  if (ssidCheckInterval) {
    clearInterval(ssidCheckInterval)
    ssidCheckInterval = null
  }
}
