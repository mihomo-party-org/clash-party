import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import iconv from 'iconv-lite'
import { getCurrentSSID, startSSIDCheck, stopSSIDCheck } from './ssid'

type ExecFileCallback = (error: Error | null, stdout: Buffer | string, stderr: string) => void
type CommandOutput = string | Buffer | Error
type CustomExec = (
  file: string,
  args: string[],
  env?: NodeJS.ProcessEnv
) => CommandOutput | undefined

const h = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  mode: 'rule',
  ssid: 'Home' as string | undefined,
  probeCalls: 0,
  configPending: null as (() => void) | null,
  probePending: null as (() => void) | null,
  customExec: null as CustomExec | null,
  linuxIfaces: [{ name: 'wlan0', state: 'up', nl80211: true, wireless: true }] as {
    name: string
    state: string
    nl80211?: boolean
    wireless?: boolean
  }[],
  networkId: 1,
  extraIface: false,
  currentProfile: 'default',
  profiles: [{ id: 'default' }, { id: 'work' }, { id: 'custom' }],
  patchControledMihomoConfig: vi.fn(),
  patchMihomoConfig: vi.fn(),
  changeCurrentProfile: vi.fn(),
  send: vi.fn(),
  warn: vi.fn()
}))

vi.mock('child_process', () => ({
  execFile: (
    file: string,
    args: string[],
    options: { env?: NodeJS.ProcessEnv },
    cb: ExecFileCallback
  ) => {
    if (h.customExec) {
      const out = h.customExec(file, args, options.env)
      if (out === undefined) {
        cb(Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' }), Buffer.alloc(0), '')
      } else if (out instanceof Error) {
        cb(out, Buffer.alloc(0), '')
      } else {
        cb(null, Buffer.isBuffer(out) ? out : Buffer.from(out), '')
      }
      return
    }

    h.probeCalls++
    const finish = (): void => {
      const out = h.ssid ? `    SSID : ${h.ssid}\r\n` : '    State : disconnected\r\n'
      cb(null, Buffer.from(out), '')
    }
    if (h.probePending) {
      h.probePending = finish
      return
    }
    finish()
  }
}))

vi.mock('fs', () => ({
  readdirSync: () => h.linuxIfaces.map((i) => i.name),
  existsSync: (p: string) => {
    const iface = h.linuxIfaces.find((i) => p.startsWith(`/sys/class/net/${i.name}/`))
    if (!iface) return false
    if (p.endsWith('/phy80211')) return Boolean(iface.nl80211)
    if (p.endsWith('/wireless')) return Boolean(iface.wireless)
    return false
  },
  readFileSync: (p: string) => {
    const iface = h.linuxIfaces.find((i) => p === `/sys/class/net/${i.name}/operstate`)
    return `${iface?.state ?? 'down'}\n`
  }
}))

vi.mock('os', () => ({
  networkInterfaces: () => ({
    en0: [{ address: `10.0.0.${h.networkId}`, mac: 'aa' }],
    ...(h.extraIface ? { Mihomo: [{ address: '198.18.0.1', mac: '00' }] } : {})
  })
}))
vi.mock('electron', () => ({ ipcMain: { emit: vi.fn() } }))
vi.mock('../config', () => ({
  getAppConfig: async () => {
    if (h.configPending) {
      await new Promise<void>((resolve) => {
        h.configPending = resolve
      })
    }
    return { ...h.config }
  },
  patchAppConfig: async (patch: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete h.config[key]
      else h.config[key] = value
    }
  },
  getControledMihomoConfig: async () => ({ mode: h.mode }),
  patchControledMihomoConfig: h.patchControledMihomoConfig
}))
vi.mock('../config/profile', () => ({
  changeCurrentProfile: h.changeCurrentProfile,
  getProfileConfig: async () => ({ current: h.currentProfile, items: h.profiles })
}))
vi.mock('../core/mihomoApi', () => ({ patchMihomoConfig: h.patchMihomoConfig }))
vi.mock('../window', () => ({ mainWindow: { webContents: { send: h.send } } }))
vi.mock('../resolve/tray', () => ({ updateTrayIcon: vi.fn(async () => {}) }))
vi.mock('../utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: h.warn, error: vi.fn(), debug: vi.fn() })
}))

const originalPlatform = process.platform

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform })
}

async function moveTo(name: string | undefined): Promise<void> {
  h.ssid = name
  h.networkId++
  await vi.advanceTimersByTimeAsync(15000)
}

function modeCalls(): string[] {
  return h.patchMihomoConfig.mock.calls.map(([patch]) => patch.mode)
}

beforeEach(() => {
  vi.useFakeTimers()
  setPlatform('win32')
  h.config = { pauseSSID: ['Home'] }
  h.mode = 'rule'
  h.ssid = 'Home'
  h.probeCalls = 0
  h.configPending = null
  h.probePending = null
  h.customExec = null
  h.linuxIfaces = [{ name: 'wlan0', state: 'up', nl80211: true, wireless: true }]
  h.networkId = 1
  h.extraIface = false
  h.currentProfile = 'default'
  h.profiles = [{ id: 'default' }, { id: 'work' }, { id: 'custom' }]
  h.patchControledMihomoConfig.mockReset().mockImplementation(async (patch) => {
    if (patch.mode) h.mode = patch.mode
  })
  h.patchMihomoConfig.mockReset().mockResolvedValue(undefined)
  h.changeCurrentProfile.mockReset().mockImplementation(async (id: string) => {
    h.currentProfile = id
  })
  h.send.mockReset()
  h.warn.mockReset()
})

afterEach(() => {
  stopSSIDCheck()
  vi.unstubAllEnvs()
  vi.useRealTimers()
  setPlatform(originalPlatform)
})

describe('platform SSID probes', () => {
  it.each([
    [
      'UTF-8 with colons & blank adapter',
      'utf8',
      '65001',
      '    SSID :   \r\n    SSID : Home: 5G\r\n    BSSID : aa:bb\r\n',
      'Home: 5G'
    ],
    ['Chinese GBK', 'cp936', '936', '    名称 : WLAN\r\n    SSID : 家里WiFi\r\n', '家里WiFi'],
    [
      'Western European DOS OEM codepage (CP850)',
      'cp850',
      '850',
      '    SSID : Café Müller\r\n',
      'Café Müller'
    ],
    ['disconnected', 'utf8', '65001', 'There is no wireless interface.\r\n', undefined]
  ])('Windows netsh parses %s', async (_label, encoding, oemcp, text, expected) => {
    setPlatform('win32')
    stopSSIDCheck()
    const raw = encoding === 'utf8' ? Buffer.from(text, 'utf8') : iconv.encode(text, encoding)
    h.customExec = (file) => (file === 'netsh' ? raw : `    OEMCP    REG_SZ    ${oemcp}\r\n`)

    await expect(getCurrentSSID()).resolves.toBe(expected)
  })

  it('Windows OEMCP lookup retries after transient reg failure and caches valid codepage', async () => {
    setPlatform('win32')
    stopSSIDCheck()
    const raw = iconv.encode('    SSID : 家里WiFi\r\n', 'cp936')
    let regOk = false
    let regCalls = 0
    h.customExec = (file) => {
      if (file === 'netsh') return raw
      regCalls++
      return regOk ? '    OEMCP    REG_SZ    936\r\n' : new Error('reg timeout')
    }

    await expect(getCurrentSSID()).resolves.not.toBe('家里WiFi')
    regOk = true
    await expect(getCurrentSSID()).resolves.toBe('家里WiFi')
    await expect(getCurrentSSID()).resolves.toBe('家里WiFi')
    expect(regCalls).toBe(2)
  })

  it.each([
    ['active Wi-Fi', 'LinkStatusActive : TRUE\n  SSID : Home: 5G\n', '', 'Home: 5G'],
    [
      'link down',
      'LinkStatusActive : FALSE\n  SSID : Stale\n',
      'Current Wi-Fi Network: Stale\n',
      undefined
    ],
    [
      'blank SSID line without newline bleed',
      'SSID :   \n  Security : WPA2\n',
      'You are not associated.\n',
      undefined
    ],
    [
      'redacted SSID on macOS 15.6+ returns undefined safely',
      'LinkStatusActive : TRUE\n  SSID : <redacted>\n',
      '',
      undefined
    ],
    [
      'legacy macOS falls back to networksetup',
      'DHCP : {}\n',
      'Current AirPort Network: LegacyMac\n',
      'LegacyMac'
    ]
  ])('macOS probe handles %s', async (_label, summaryBody, airportOut, expected) => {
    setPlatform('darwin')
    stopSSIDCheck()
    h.customExec = (file, args) => {
      if (file === 'networksetup' && args[0] === '-listallhardwareports') {
        return 'Hardware Port: Wi-Fi\nDevice: en0\n'
      }
      if (file === 'ipconfig') return `<dictionary> {\n  ${summaryBody}}\n`
      return airportOut
    }

    await expect(getCurrentSSID()).resolves.toBe(expected)
  })

  it('Linux probe short-circuits on down interfaces and local AP hotspots', async () => {
    setPlatform('linux')
    const calls: string[] = []
    h.customExec = (file) => {
      calls.push(file)
      return 'Not connected.\n'
    }

    h.linuxIfaces = [
      { name: 'eth0', state: 'up' },
      { name: 'wlan0', state: 'down', nl80211: true, wireless: true }
    ]
    await expect(getCurrentSSID()).resolves.toBeUndefined()
    expect(calls).toEqual([])

    h.linuxIfaces = [{ name: 'wlan0', state: 'up', nl80211: true }]
    await expect(getCurrentSSID()).resolves.toBeUndefined()
    expect(calls).toEqual(['iw'])

    calls.length = 0
    h.customExec = (file) => {
      calls.push(file)
      return ''
    }
    h.linuxIfaces = [{ name: 'wlan0', state: 'up', nl80211: false, wireless: true }]
    await expect(getCurrentSSID()).resolves.toBeUndefined()
    expect(calls).toEqual(['nmcli', 'iwctl'])
  })

  it('Linux probe decodes iw escapes and falls back to nmcli and iwctl', async () => {
    setPlatform('linux')
    vi.stubEnv('LC_ALL', 'zh_CN.UTF-8')
    vi.stubEnv('LC_CTYPE', '')

    h.customExec = (file) =>
      file === 'iw'
        ? 'Connected to aa:bb (on wlan0)\n\tSSID: Cafe\\x20\\xe5\\x8e\\x85\\x5cx41\n'
        : undefined
    await expect(getCurrentSSID()).resolves.toBe('Cafe 厅\\x41')

    let capturedEnv: NodeJS.ProcessEnv | undefined
    const nmcliArgs: string[][] = []
    h.customExec = (file, args, env) => {
      capturedEnv = env
      if (file === 'iw') return 'Connected to aa:bb (on wlan0)\n\tSSID: \\x00\\x00\\x00\n'
      if (file !== 'nmcli') return undefined
      nmcliArgs.push(args)
      if (args.includes('--active')) {
        return [
          '802-11-wireless:activating:u-connecting',
          '802-11-wireless:activated:u-ap',
          '802-11-wireless:activated:u-sta'
        ].join('\n')
      }
      if (args.includes('u-connecting')) {
        return '802-11-wireless.mode:infrastructure\n802-11-wireless.ssid:Unassociated\n'
      }
      return args.includes('u-ap')
        ? '802-11-wireless.mode:ap\n802-11-wireless.ssid:LocalHotspot\n'
        : '802-11-wireless.mode:infrastructure\n802-11-wireless.ssid:隐藏:WiFi\n'
    }
    await expect(getCurrentSSID()).resolves.toBe('隐藏:WiFi')
    expect(capturedEnv?.LC_ALL).toBeUndefined()
    expect(capturedEnv?.LC_CTYPE).toBe('zh_CN.UTF-8')
    expect(nmcliArgs).toHaveLength(3)
    expect(nmcliArgs.some((a) => a.includes('u-connecting'))).toBe(false)
    expect(nmcliArgs.every((a) => a[0] === '-c' && a[1] === 'no')).toBe(true)

    const esc = String.fromCharCode(0x1b)
    h.customExec = (file) =>
      file === 'iwctl'
        ? `  State ${esc}[32mconnected${esc}[0m\n  Connected network  Arch IWD 5G  \n`
        : undefined
    await expect(getCurrentSSID()).resolves.toBe('Arch IWD 5G')
  })
})

describe('SSID orchestration and state transitions', () => {
  it('pauses to direct, defaults omitted controlDns, ignores TUN churn, and restores rule', async () => {
    h.config = { pauseSSID: ['Home'], disableDnsOnPauseSSID: true }
    await startSSIDCheck()
    expect(modeCalls()).toEqual(['direct'])
    expect(h.config.pausedBySSID).toBe(true)
    expect(h.config.controlDns).toBe(false)
    expect(h.config.controlDnsBeforePause).toBe(false)
    expect(h.probeCalls).toBe(1)

    h.extraIface = true
    await vi.advanceTimersByTimeAsync(15000)
    expect(h.probeCalls).toBe(1)

    await moveTo('Office')
    expect(modeCalls()).toEqual(['direct', 'rule'])
    expect(h.config.pausedBySSID).toBeUndefined()
  })

  it('retries failed switches, preserves saved DNS, and respects user-picked modes', async () => {
    h.config = { pauseSSID: ['Home', 'Cafe'], disableDnsOnPauseSSID: true, controlDns: true }
    h.patchMihomoConfig.mockRejectedValueOnce(new Error('Core initializing'))

    await startSSIDCheck()
    expect(modeCalls()).toEqual(['direct'])
    expect(h.send).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(15000)
    expect(modeCalls()).toEqual(['direct', 'direct'])
    expect(h.config.controlDns).toBe(false)
    expect(h.config.controlDnsBeforePause).toBe(true)

    await moveTo('Cafe')
    expect(h.config.controlDnsBeforePause).toBe(true)

    h.patchMihomoConfig.mockRejectedValueOnce(new Error('Core busy'))
    await moveTo('Office')
    expect(h.config.pausedBySSID).toBe(true)
    h.mode = 'global'
    await vi.advanceTimersByTimeAsync(15000)
    expect(modeCalls()).toEqual(['direct', 'direct', 'direct', 'rule'])
    expect(h.config.pausedBySSID).toBeUndefined()
  })

  it('caps retries on persistent core failure and recovers on next network change', async () => {
    h.patchMihomoConfig.mockRejectedValue(new Error('Core down'))
    await startSSIDCheck()
    await vi.advanceTimersByTimeAsync(15000 * 30)

    expect(modeCalls()).toHaveLength(7)
    expect(h.probeCalls).toBe(7)

    h.patchMihomoConfig.mockResolvedValue(undefined)
    await moveTo('Office')
    expect(modeCalls()).toHaveLength(8)
    expect(modeCalls().at(-1)).toBe('rule')
    expect(h.config.pausedBySSID).toBeUndefined()
  })

  it('restores rule after restart, keeps user direct, and clears empty pause', async () => {
    h.config = { pauseSSID: ['Home'], pausedBySSID: true }
    h.mode = 'direct'
    h.ssid = undefined
    await startSSIDCheck()
    expect(modeCalls()).toEqual(['rule'])
    expect(h.config.pausedBySSID).toBeUndefined()

    stopSSIDCheck()
    h.patchMihomoConfig.mockReset()
    h.config = { pauseSSID: ['Home'] }
    h.mode = 'direct'
    h.ssid = 'Office'
    await startSSIDCheck()
    expect(h.patchMihomoConfig).not.toHaveBeenCalled()

    stopSSIDCheck()
    h.config = { pauseSSID: [], pausedBySSID: true }
    h.mode = 'direct'
    await startSSIDCheck()
    expect(h.config.pausedBySSID).toBeUndefined()
    expect(h.patchMihomoConfig).not.toHaveBeenCalled()
  })

  it('applies runtime pauseSSID edits and cancels in-flight probes on stop', async () => {
    h.config = { pauseSSID: ['Office'] }
    h.ssid = 'Office'
    await startSSIDCheck()
    expect(modeCalls()).toEqual(['direct'])

    h.config.pauseSSID = []
    h.mode = 'rule'
    await vi.advanceTimersByTimeAsync(15000)
    expect(h.config.pausedBySSID).toBeUndefined()

    h.config.pauseSSID = ['Office']
    await vi.advanceTimersByTimeAsync(15000)
    expect(modeCalls()).toEqual(['direct', 'direct'])

    h.config.pauseSSID = ['Home']
    await vi.advanceTimersByTimeAsync(15000)
    expect(modeCalls()).toEqual(['direct', 'direct', 'rule'])

    stopSSIDCheck()
    h.patchMihomoConfig.mockReset()
    const callsBeforeStop = h.probeCalls
    h.probePending = () => {}
    const pending = startSSIDCheck()
    await vi.waitFor(() => expect(h.probeCalls).toBe(callsBeforeStop + 1))
    stopSSIDCheck()
    h.probePending()
    await pending
    expect(h.patchMihomoConfig).not.toHaveBeenCalled()
  })

  it('switches and restores profiles via ssidProfileMap with startup retry', async () => {
    h.config = { ssidProfileMap: { Office: 'work', Ghost: 'missing' }, ssidProfileRestore: true }
    h.ssid = 'toString'
    await startSSIDCheck()
    expect(h.changeCurrentProfile).not.toHaveBeenCalled()

    h.changeCurrentProfile.mockRejectedValueOnce(new Error('Core is still initializing'))
    await moveTo('Office')
    expect(h.changeCurrentProfile).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(15000)
    expect(h.currentProfile).toBe('work')

    await moveTo('Ghost')
    expect(h.warn).toHaveBeenCalled()

    await moveTo('Cafe')
    expect(h.currentProfile).toBe('default')
  })

  it('recovers after partial failure on roam-back and cleans up orphaned DNS state', async () => {
    h.config = { pauseSSID: ['Home'], disableDnsOnPauseSSID: true, controlDns: true }
    h.ssid = 'Office'
    await startSSIDCheck()

    h.patchMihomoConfig.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error('Core busy')), 5000)
        })
    )
    h.ssid = 'Home'
    h.networkId++
    await vi.advanceTimersByTimeAsync(20000)
    expect(h.mode).toBe('direct')
    expect(h.config.pausedBySSID).toBe(true)

    h.ssid = 'Office'
    h.networkId++
    await vi.advanceTimersByTimeAsync(10000)
    expect(h.mode).toBe('rule')
    expect(modeCalls()).toEqual(['direct', 'rule'])
    expect(h.config.pausedBySSID).toBeUndefined()

    const probesAfterRestore = h.probeCalls
    await vi.advanceTimersByTimeAsync(10000)
    expect(h.probeCalls).toBe(probesAfterRestore)

    stopSSIDCheck()
    h.config = { pauseSSID: ['Home'], disableDnsOnPauseSSID: true, controlDns: true }
    h.mode = 'rule'
    h.ssid = 'Home'
    h.patchControledMihomoConfig.mockRejectedValueOnce(new Error('generateProfile failed'))
    await startSSIDCheck()
    expect(h.mode).toBe('rule')
    expect(h.config.controlDns).toBe(false)
    expect(h.config.controlDnsBeforePause).toBe(true)

    await moveTo('Office')
    expect(h.config.pausedBySSID).toBeUndefined()
    expect(h.config.controlDns).toBe(true)
    expect(h.config.controlDnsBeforePause).toBeUndefined()
  })

  it('isolates restarted sessions during getAppConfig and cancels mid-switch stop', async () => {
    const sentinel = (): void => {}
    h.configPending = sentinel
    const first = startSSIDCheck()
    await vi.waitFor(() => expect(h.configPending).not.toBe(sentinel))
    const releaseFirst = h.configPending
    h.configPending = null

    const second = startSSIDCheck()
    releaseFirst?.()
    await Promise.all([first, second])
    expect(h.probeCalls).toBe(1)
    expect(modeCalls()).toEqual(['direct'])

    stopSSIDCheck()
    h.send.mockReset()
    h.config = { ssidProfileMap: { Office: 'work' }, ssidProfileRestore: true }
    h.ssid = 'Office'
    let releaseProfile: (() => void) | undefined
    h.changeCurrentProfile.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseProfile = resolve
        })
    )
    const switching = startSSIDCheck()
    await vi.waitFor(() => expect(releaseProfile).toBeDefined())
    stopSSIDCheck()
    releaseProfile?.()
    await switching
    expect(h.send).not.toHaveBeenCalled()
  })

  it('decouples mode notify from profile retry, keeps empty pause contract, and avoids profile leaks', async () => {
    h.config = { pauseSSID: ['Home'], ssidProfileMap: { Office: 'work' } }
    h.ssid = 'Home'
    await startSSIDCheck()
    h.send.mockReset()

    h.changeCurrentProfile.mockRejectedValueOnce(new Error('Core busy'))
    await moveTo('Office')
    expect(h.send).toHaveBeenCalledWith('controledMihomoConfigUpdated')
    h.mode = 'global'
    await vi.advanceTimersByTimeAsync(15000)
    expect(h.currentProfile).toBe('work')
    expect(h.mode).toBe('global')

    await moveTo('Home')
    expect(h.mode).toBe('direct')
    h.config.pauseSSID = []
    await vi.advanceTimersByTimeAsync(15000)
    expect(h.config.pausedBySSID).toBeUndefined()
    expect(h.mode).toBe('direct')

    stopSSIDCheck()
    h.currentProfile = 'default'
    h.config = { ssidProfileMap: { Office: 'work' }, ssidProfileRestore: false }
    h.ssid = 'Office'
    await startSSIDCheck()
    expect(h.currentProfile).toBe('work')

    await moveTo('Cafe')
    h.currentProfile = 'custom'
    h.config.ssidProfileRestore = true
    h.config.ssidProfileMap = { Office: 'work', Cafe: 'work' }
    await vi.advanceTimersByTimeAsync(15000)
    expect(h.currentProfile).toBe('work')

    h.config.ssidProfileMap = { Office: 'work', Cafe: '' }
    await vi.advanceTimersByTimeAsync(15000)
    expect(h.currentProfile).toBe('custom')

    await moveTo('Office')
    expect(h.currentProfile).toBe('work')
    h.config.ssidProfileMap = {}
    await vi.advanceTimersByTimeAsync(15000)
    h.currentProfile = 'default'
    h.config.ssidProfileMap = { Office: 'work' }
    await moveTo('Airport')
    expect(h.currentProfile).toBe('default')
  })

  it('keeps pausedBySSID and direct mode when macOS redacts SSID, then restores on network change', async () => {
    setPlatform('darwin')
    stopSSIDCheck()
    h.config = { pauseSSID: ['Home'], pausedBySSID: true }
    h.mode = 'direct'
    let ipconfigCalls = 0
    let redacted = true
    h.customExec = (file) => {
      if (file === 'networksetup') return 'Hardware Port: Wi-Fi\nDevice: en0\n'
      ipconfigCalls++
      const ssid = redacted ? '<redacted>' : 'Office'
      return `LinkStatusActive : TRUE\n  SSID : ${ssid}\n`
    }

    await startSSIDCheck()
    expect(h.patchMihomoConfig).not.toHaveBeenCalled()
    expect(h.patchControledMihomoConfig).not.toHaveBeenCalled()
    expect(h.config.pausedBySSID).toBe(true)
    expect(h.warn).toHaveBeenCalledTimes(1)
    expect(ipconfigCalls).toBe(1)

    await vi.advanceTimersByTimeAsync(15000 * 3)
    expect(ipconfigCalls).toBe(1)
    expect(h.warn).toHaveBeenCalledTimes(1)

    redacted = false
    h.networkId++
    await vi.advanceTimersByTimeAsync(15000)
    expect(modeCalls()).toEqual(['rule'])
    expect(h.config.pausedBySSID).toBeUndefined()
  })

  it('keeps mapped profile when macOS redacts SSID', async () => {
    setPlatform('darwin')
    stopSSIDCheck()
    h.config = { ssidProfileMap: { Office: 'work' }, ssidProfileRestore: true }
    h.ssid = 'Office'
    h.currentProfile = 'default'
    let redacted = false
    h.customExec = (file) => {
      if (file === 'networksetup') return 'Hardware Port: Wi-Fi\nDevice: en0\n'
      const ssid = redacted ? '<redacted>' : 'Office'
      return `LinkStatusActive : TRUE\n  SSID : ${ssid}\n`
    }

    await startSSIDCheck()
    expect(h.currentProfile).toBe('work')
    h.changeCurrentProfile.mockClear()

    redacted = true
    h.networkId++
    await vi.advanceTimersByTimeAsync(15000)
    expect(h.changeCurrentProfile).not.toHaveBeenCalled()
    expect(h.currentProfile).toBe('work')
    expect(h.warn).toHaveBeenCalledTimes(1)
  })
})
