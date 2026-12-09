import { createServer } from 'node:http'
import { once } from 'node:events'
import { afterEach, describe, expect, it } from 'vitest'
import { configureRemoteCore, createRemoteCoreClient, getRemoteCore } from './remoteCore'

afterEach(() => configureRemoteCore(undefined))

describe('remote Mihomo', () => {
  it('keeps the system proxy port separate from the controller port', () => {
    configureRemoteCore({ enabled: true, url: 'http://192.168.1.5:9090/', proxyPort: 7890 })

    expect(getRemoteCore()).toMatchObject({
      origin: 'http://192.168.1.5:9090',
      hostname: '192.168.1.5',
      proxyPort: 7890
    })
  })

  it('authenticates to the NAS and only sends supported mutations', async () => {
    const requests: string[] = []
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      requests.push(
        `${request.method} ${request.url} ${request.headers.authorization} ${Buffer.concat(chunks)}`
      )
      response.writeHead(204).end()
    }).listen(0, '127.0.0.1')
    await once(server, 'listening')

    try {
      const address = server.address()
      if (typeof address !== 'object' || !address) throw new Error('Missing test server address')
      configureRemoteCore({
        enabled: true,
        url: `http://127.0.0.1:${address.port}`,
        proxyPort: 7890,
        secret: 'test-secret'
      })
      const client = createRemoteCoreClient()

      await client.put('/proxies/Selector', { name: 'JP' })
      await client.patch('/configs', { mode: 'global' })
      await expect(client.patch('/configs', { tun: { enable: true } })).rejects.toThrow()
      await expect(client.delete('/connections')).rejects.toThrow()
      await expect(client.post('/restart')).rejects.toThrow()

      expect(requests).toEqual([
        'PUT /proxies/Selector Bearer test-secret {"name":"JP"}',
        'PATCH /configs Bearer test-secret {"mode":"global"}'
      ])
    } finally {
      server.close()
      await once(server, 'close')
    }
  })
})
