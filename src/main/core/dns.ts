import { exec, execFile } from 'child_process'
import { promisify } from 'util'
import { net } from 'electron'
import axios from 'axios'
import { getAppConfig, patchAppConfig } from '../config'

const execPromise = promisify(exec)
const execFilePromise = promisify(execFile)
const helperSocketPath = '/tmp/mihomo-party-helper.sock'
const publicDNS = '223.5.5.5'
const emptyDNS = 'Empty'

let setPublicDNSTimer: NodeJS.Timeout | null = null
let recoverDNSTimer: NodeJS.Timeout | null = null

interface DNSOperationOptions {
  force?: boolean
  timeout?: number
}

export async function getDefaultDevice(): Promise<string> {
  const { stdout: deviceOut } = await execPromise(`route -n get default`)
  let device = deviceOut.split('\n').find((s) => s.includes('interface:'))
  device = device?.trim().split(' ').slice(1).join(' ')
  if (!device) throw new Error('Get device failed')
  return device
}

async function getDefaultService(): Promise<string> {
  const device = await getDefaultDevice()
  const { stdout: order } = await execPromise(`networksetup -listnetworkserviceorder`)
  const block = order.split('\n\n').find((s) => s.includes(`Device: ${device}`))
  if (!block) throw new Error('Get networkservice failed')
  for (const line of block.split('\n')) {
    if (line.match(/^\(\d+\).*/)) {
      return line.trim().split(' ').slice(1).join(' ')
    }
  }
  throw new Error('Get service failed')
}

async function getCurrentDNS(): Promise<string> {
  const service = await getDefaultService()
  const { stdout: dns } = await execPromise(`networksetup -getdnsservers "${service}"`)
  if (dns.startsWith("There aren't any DNS Servers set on")) {
    return emptyDNS
  }
  return dns.trim().replace(/\n/g, ' ')
}

async function getOriginDNS(signal?: AbortSignal): Promise<void> {
  const currentDNS = await getCurrentDNS()
  if (signal?.aborted) return
  await patchAppConfig({ originDNS: currentDNS })
}

async function setDNS(dns: string, timeout?: number, signal?: AbortSignal): Promise<void> {
  const service = await getDefaultService()
  signal?.throwIfAborted()
  try {
    await axios.post(
      'http://localhost/dns',
      { service, dns },
      {
        socketPath: helperSocketPath,
        ...(timeout === undefined ? {} : { timeout }),
        ...(signal ? { signal } : {})
      }
    )
  } catch (error) {
    // 退出清理使用有界 helper 请求；此时不能再弹授权框或启动无界的 osascript fallback。
    // 被取消的请求也不再走 fallback。
    if (timeout !== undefined || signal?.aborted) throw error
    // fallback to osascript if helper not available
    const shell = `networksetup -setdnsservers "${service}" ${dns}`
    // JSON.stringify 转义命令里的引号，否则 AppleScript 会在服务名处报语法错误
    const command = `do shell script ${JSON.stringify(shell)} with administrator privileges`
    // 取消时结束还在等授权的 osascript 进程，这条命令就不会再执行
    await execFilePromise('osascript', ['-e', command], { signal })
  }
}

// 设置/恢复系统 DNS 的入口不止一个（核心启停、退出、TUN 开关），必须排队执行：
// 恢复先完成、晚到的设置后落地时，originDNS 已被清空，系统 DNS 会一直停在公共 DNS
let dnsOperations: Promise<unknown> = Promise.resolve()
// 退出恢复用它作废此前发起的设置公共 DNS 操作，见 recoverDNS
let publicDNSAbort = new AbortController()
// 每次调用 setPublicDNS / recoverDNS 都代表最新的目标。还在排队或在等网络恢复的旧操作，
// 轮到执行时发现已经过时就放弃：否则停止内核时断网推迟的恢复，会在新内核设好公共 DNS
// 之后才执行，TUN 开着而系统 DNS 停在原来的值（#2352）
let latestDNSRequest = 0

function cancelDNSRetries(): void {
  if (setPublicDNSTimer) clearTimeout(setPublicDNSTimer)
  if (recoverDNSTimer) clearTimeout(recoverDNSTimer)
  setPublicDNSTimer = null
  recoverDNSTimer = null
}

function enqueueDNSOperation(operation: () => Promise<void>): Promise<void> {
  const result = dnsOperations.then(operation, operation)
  dnsOperations = result.catch(() => {})
  return result
}

export function setPublicDNS(): Promise<void> {
  if (process.platform !== 'darwin') return Promise.resolve()
  cancelDNSRetries()
  const request = ++latestDNSRequest
  const { signal } = publicDNSAbort
  return enqueueDNSOperation(() => applyPublicDNS(signal, request))
}

async function applyPublicDNS(signal: AbortSignal, request: number): Promise<void> {
  if (signal.aborted || request !== latestDNSRequest) return
  if (net.isOnline()) {
    const currentDNS = await getCurrentDNS()
    if (currentDNS !== publicDNS) {
      const { originDNS } = await getAppConfig()
      if (signal.aborted) return
      if (!originDNS) await getOriginDNS(signal)
      try {
        await setDNS(publicDNS, undefined, signal)
      } catch (error) {
        // 被退出恢复取消，不算失败
        if (!signal.aborted) throw error
      }
    }
  } else {
    if (setPublicDNSTimer) clearTimeout(setPublicDNSTimer)
    setPublicDNSTimer = setTimeout(() => {
      setPublicDNSTimer = null
      enqueueDNSOperation(() => applyPublicDNS(signal, request))
    }, 5000)
  }
}

export async function recoverDNS(options: DNSOperationOptions = {}): Promise<void> {
  if (process.platform !== 'darwin') return
  cancelDNSRetries()
  const request = ++latestDNSRequest
  if (options.timeout === undefined) {
    return enqueueDNSOperation(() => restoreOriginDNS(options, request))
  }
  // 退出清理有时间预算，不能一直等排在前面的操作，所以先作废此前发起的设置公共 DNS 操作：
  // 还没写入的不再写，正在发的请求被取消（包括结束等授权的 osascript）。否则恢复先完成、
  // 旧请求随后写入，系统 DNS 又会变回公共 DNS，而 originDNS 已被清空，再也恢复不回来。
  publicDNSAbort.abort()
  publicDNSAbort = new AbortController()
  // 取消后排在前面的操作很快就会结束；最多等 timeout 毫秒，再照常恢复
  let waitTimer: NodeJS.Timeout | undefined
  const settled = Promise.race([
    dnsOperations,
    new Promise((resolve) => (waitTimer = setTimeout(resolve, options.timeout)))
  ]).finally(() => clearTimeout(waitTimer))
  const result = settled.then(() => restoreOriginDNS(options, request))
  dnsOperations = result.catch(() => {})
  return result
}

async function restoreOriginDNS(options: DNSOperationOptions, request: number): Promise<void> {
  // 强制恢复（退出时）总要执行，不因之后的请求放弃
  if (!options.force && request !== latestDNSRequest) return
  if (net.isOnline() || options.force) {
    const { originDNS } = await getAppConfig()
    if (originDNS) {
      await setDNS(originDNS, options.timeout)
      await patchAppConfig({ originDNS: undefined })
    }
  } else {
    if (recoverDNSTimer) clearTimeout(recoverDNSTimer)
    recoverDNSTimer = setTimeout(() => {
      recoverDNSTimer = null
      enqueueDNSOperation(() => restoreOriginDNS(options, request))
    }, 5000)
  }
}
