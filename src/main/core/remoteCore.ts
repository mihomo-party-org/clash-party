import axios, { type AxiosInstance } from 'axios'
import WebSocket from 'ws'
import i18next from 'i18next'
import { isRemoteProxyPort, parseRemoteControllerUrl } from '../../shared/remoteCore'

let settings: IRemoteCoreSettings | undefined

// Only the startup and switch transactions change the active backend.
export function configureRemoteCore(config: IRemoteCoreSettings | undefined): void {
  settings = config && { ...config }
}

export function getCoreSettings(): IRemoteCoreSettings | undefined {
  return settings && { ...settings }
}

export function isRemoteCoreEnabled(): boolean {
  return settings?.enabled === true
}

export function getRemoteCore(
  config = settings
): { origin: string; hostname: string; proxyPort: number; secret?: string } | undefined {
  if (!config?.enabled) return undefined
  const url = parseRemoteControllerUrl(config.url)
  if (!url || !isRemoteProxyPort(config.proxyPort)) {
    throw new Error(i18next.t('remoteCore.invalidEndpoint'))
  }
  return {
    origin: url.origin,
    hostname: url.hostname,
    proxyPort: config.proxyPort,
    secret: config.secret
  }
}

export function createRemoteCoreClient(config = settings): AxiosInstance {
  const endpoint = getRemoteCore(config)
  if (!endpoint) throw new Error('Remote Mihomo is disabled')
  const client = axios.create({
    baseURL: endpoint.origin,
    headers: endpoint.secret ? { Authorization: `Bearer ${endpoint.secret}` } : {},
    proxy: false,
    maxRedirects: 0,
    timeout: 5000
  })

  client.interceptors.request.use((request) => {
    const target = new URL(request.url || '/', endpoint.origin)
    const method = request.method
    const path = target.pathname
    const selection = /^\/proxies\/[^/]+$/.test(path) && (method === 'put' || method === 'delete')
    const refreshProvider =
      method === 'put' && /^\/providers\/(proxies|rules)\/[^/]+$/.test(path) && request.data == null
    const closeConnection = method === 'delete' && /^\/connections\/[^/]+$/.test(path)
    const mode = request.data?.mode
    const modeChange =
      method === 'patch' &&
      path === '/configs' &&
      Object.keys(request.data ?? {}).length === 1 &&
      (mode === 'rule' || mode === 'global' || mode === 'direct')
    if (
      target.origin !== endpoint.origin ||
      !(method === 'get' || selection || modeChange || refreshProvider || closeConnection)
    ) {
      throw new Error(i18next.t('remoteCore.managedOnServer'))
    }
    return request
  })
  return client
}

export function createRemoteCoreSocket(path: string): { ws: WebSocket; wsUrl: string } {
  const endpoint = getRemoteCore()
  if (!endpoint) throw new Error('Remote Mihomo is disabled')
  const wsUrl = `${endpoint.origin.replace(/^http/, 'ws')}${path}`
  return {
    ws: new WebSocket(wsUrl, {
      headers: endpoint.secret ? { Authorization: `Bearer ${endpoint.secret}` } : {},
      handshakeTimeout: 5000
    }),
    wsUrl
  }
}
