import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { once } from 'node:events'
import { lookup } from 'node:dns/promises'
import i18next from 'i18next'
import { createRemoteCoreClient, getRemoteCore } from './remoteCore'

function socketHost(host: string): string {
  return host.replace(/^\[|\]$/g, '')
}

// Mihomo can start its API even when another process already owns the mixed port.
export async function assertLocalPortAvailable(port: number): Promise<void> {
  const probe = createServer()
  probe.listen(port, '127.0.0.1')
  await once(probe, 'listening')
  await new Promise<void>((resolve) => probe.close(() => resolve()))
}

// A working controller does not imply that the LAN mixed port is usable.
export async function checkMixedPort(host: string, port: number): Promise<void> {
  const socket = createConnection({ host: socketHost(host), port })
  const timeout = setTimeout(
    () => socket.destroy(new Error(i18next.t('remoteCore.proxyFailed'))),
    5000
  )
  try {
    await once(socket, 'connect')
    socket.write(Buffer.from([5, 1, 0]))
    let reply = Buffer.alloc(0)
    for await (const chunk of socket) {
      reply = Buffer.concat([reply, chunk])
      if (reply.length >= 2) break
    }
    if (reply[0] !== 5 || reply[1] !== 0) throw new Error(i18next.t('remoteCore.proxyFailed'))
  } finally {
    clearTimeout(timeout)
    socket.destroy()
  }
}

export async function checkRemoteTarget(config: IRemoteCoreSettings): Promise<void> {
  const endpoint = getRemoteCore(config)
  if (!endpoint) throw new Error(i18next.t('remoteCore.invalidEndpoint'))
  const client = createRemoteCoreClient(config)
  const [version, configResponse, proxies] = await Promise.all([
    client.get<IMihomoVersion>('/version'),
    client.get<IMihomoConfig>('/configs'),
    client.get<IMihomoProxies>('/proxies'),
    checkMixedPort(endpoint.hostname, endpoint.proxyPort)
  ])
  if (!version.data?.version || !configResponse.data?.mode || !proxies.data?.proxies?.GLOBAL) {
    throw new Error(i18next.t('remoteCore.invalidEndpoint'))
  }
}

let listener: Server | undefined
const sockets = new Set<Socket>()

export function stopRemoteForwarding(): void {
  listener?.close()
  listener = undefined
  for (const socket of sockets) socket.destroy()
  sockets.clear()
}

// Clients with a fixed loopback address follow the active backend as well.
export async function startRemoteForwarding(port: number): Promise<void> {
  const endpoint = getRemoteCore()
  if (!endpoint || listener) return
  const host = socketHost(endpoint.hostname)
  const { address } = await lookup(host)
  if (
    port === endpoint.proxyPort &&
    (address.startsWith('127.') || address === '::1' || address === '0.0.0.0')
  ) {
    throw new Error(i18next.t('remoteCore.invalidEndpoint'))
  }
  const server = createServer((local) => {
    const upstream = createConnection({ host: address, port: endpoint.proxyPort })
    const close = (): void => {
      local.destroy()
      upstream.destroy()
      sockets.delete(local)
    }
    sockets.add(local)
    upstream.setTimeout(12000, close)
    upstream.once('connect', () => upstream.setTimeout(0))
    local.on('error', close).on('close', close)
    upstream.on('error', close).on('close', close)
    local.pipe(upstream).pipe(local)
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  listener = server
}
