import { once } from 'node:events'
import { createServer, type Server } from 'node:net'
import { afterEach, expect, it } from 'vitest'
import { configureRemoteCore } from './remoteCore'
import { checkMixedPort, startRemoteForwarding, stopRemoteForwarding } from './remoteProxy'

const servers: Server[] = []

async function listen(server: Server, port = 0): Promise<number> {
  servers.push(server)
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Could not start test server')
  return address.port
}

afterEach(() => {
  stopRemoteForwarding()
  configureRemoteCore(undefined)
  for (const server of servers.splice(0)) server.close()
})

it('hands the same local listener back and forth between forwarding and a local core', async () => {
  const remotePort = await listen(
    createServer((socket) => {
      socket.once('data', () => socket.end(Buffer.from([5, 0])))
    })
  )
  const local = createServer()
  const port = await listen(local)
  configureRemoteCore({ enabled: true, url: 'http://127.0.0.1:9090', proxyPort: remotePort })
  await expect(startRemoteForwarding(port)).rejects.toMatchObject({ code: 'EADDRINUSE' })
  local.close()
  await startRemoteForwarding(port)
  await checkMixedPort('127.0.0.1', port)
  stopRemoteForwarding()
  await expect(listen(createServer(), port)).resolves.toBe(port)
})

it('rejects a responding HTTP server on the configured mixed proxy port', async () => {
  const port = await listen(
    createServer((socket) => {
      socket.once('data', () => socket.end('HTTP/1.0 400 Bad Request\r\n\r\n'))
    })
  )
  await expect(checkMixedPort('127.0.0.1', port)).rejects.toThrow()
})
