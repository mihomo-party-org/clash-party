import { EventEmitter } from 'events'
import { beforeEach, describe, expect, it, vi } from 'vitest'

interface FakeHttpServer extends EventEmitter {
  listen: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
}

const h = vi.hoisted(() => ({
  servers: [] as FakeHttpServer[],
  netCreateServer: vi.fn(),
  httpCreateServer: vi.fn(),
  getAppConfig: vi.fn(),
  getControledMihomoConfig: vi.fn(),
  proxyError: vi.fn(),
  systemError: vi.fn()
}))

vi.mock('http', () => ({ default: { createServer: h.httpCreateServer } }))
vi.mock('net', () => ({ default: { createServer: h.netCreateServer } }))
vi.mock('worker_threads', () => ({ Worker: vi.fn() }))
vi.mock('electron', () => ({
  nativeImage: vi.fn(() => ({ toDataURL: () => 'data:image/png;base64,icon' }))
}))
vi.mock('express', () => {
  const app = { use: vi.fn() }
  const express = Object.assign(() => app, { static: vi.fn(() => vi.fn()) })
  return { default: express }
})
vi.mock('../utils/dirs', () => ({
  dataDir: () => '/test/data',
  mihomoWorkDir: () => '/test/work',
  subStoreDir: () => '/test/substore',
  substoreLogPath: () => '/test/log/substore.log'
}))
vi.mock('../config', () => ({
  getAppConfig: h.getAppConfig,
  getControledMihomoConfig: h.getControledMihomoConfig
}))
vi.mock('../utils/logger', () => ({
  proxyLogger: { info: vi.fn(), warn: vi.fn(), error: h.proxyError, debug: vi.fn() },
  systemLogger: { info: vi.fn(), warn: vi.fn(), error: h.systemError, debug: vi.fn() }
}))
vi.mock('../utils/logFile', () => ({ createCappedLogWritableStream: vi.fn() }))
vi.mock('../utils/chromeRequest', () => ({ get: vi.fn() }))
vi.mock('../../../resources/subStoreIcon.png?asset', () => ({ default: 'substore-icon' }))

let serverModule: typeof import('./server')

function createFakeHttpServer(): FakeHttpServer {
  const server = new EventEmitter() as FakeHttpServer
  server.listen = vi.fn()
  server.close = vi.fn()
  return server
}

async function waitForListeningServer(): Promise<FakeHttpServer> {
  await vi.waitFor(() => {
    expect(h.servers).toHaveLength(1)
    expect(h.servers[0].listen).toHaveBeenCalled()
  })
  return h.servers[0]
}

beforeEach(async () => {
  vi.resetModules()
  vi.resetAllMocks()
  h.servers = []
  h.getAppConfig.mockResolvedValue({ useSubStore: true, subStoreHost: '127.0.0.1' })
  h.getControledMihomoConfig.mockResolvedValue({})
  h.proxyError.mockResolvedValue(undefined)
  h.systemError.mockResolvedValue(undefined)

  h.netCreateServer.mockImplementation(() => {
    const probe = new EventEmitter() as EventEmitter & {
      listen: ReturnType<typeof vi.fn>
      close: ReturnType<typeof vi.fn>
    }
    probe.listen = vi.fn(() => {
      queueMicrotask(() => probe.emit('listening'))
    })
    probe.close = vi.fn((callback?: () => void) => {
      callback?.()
    })
    return probe
  })
  h.httpCreateServer.mockImplementation(() => {
    const server = createFakeHttpServer()
    h.servers.push(server)
    return server
  })

  serverModule = await import('./server')
})

describe('startSubStoreFrontendServer', () => {
  it('waits until the server is listening before resolving', async () => {
    const starting = serverModule.startSubStoreFrontendServer()
    const server = await waitForListeningServer()

    expect(server.listen).toHaveBeenCalledWith(serverModule.subStoreFrontendPort, '127.0.0.1')

    let resolved = false
    void starting.then(() => {
      resolved = true
    })
    await Promise.resolve()
    expect(resolved).toBe(false)

    server.emit('listening')
    await expect(starting).resolves.toBeUndefined()

    server.emit('error', new Error('runtime failure'))
    expect(h.proxyError).toHaveBeenCalledWith('SubStore frontend server error', expect.any(Error))

    await serverModule.stopSubStoreFrontendServer()
    expect(server.close).toHaveBeenCalledTimes(1)
    await serverModule.stopSubStoreFrontendServer()
    expect(server.close).toHaveBeenCalledTimes(1)
  })

  it('rejects when listening fails', async () => {
    h.getAppConfig.mockResolvedValue({ useSubStore: true, subStoreHost: '0.0.0.0' })
    const starting = serverModule.startSubStoreFrontendServer()
    const server = await waitForListeningServer()

    expect(server.listen).toHaveBeenCalledWith(serverModule.subStoreFrontendPort, '0.0.0.0')

    const rejection = expect(starting).rejects.toThrow('listen failed')
    server.emit('error', new Error('listen failed'))
    await rejection

    expect(h.proxyError).not.toHaveBeenCalled()
    expect(server.listenerCount('listening')).toBe(0)
    await serverModule.stopSubStoreFrontendServer()
    expect(server.close).not.toHaveBeenCalled()
  })

  it('does not start when Sub-Store is disabled', async () => {
    h.getAppConfig.mockResolvedValue({ useSubStore: false })

    await expect(serverModule.startSubStoreFrontendServer()).resolves.toBeUndefined()
    expect(h.httpCreateServer).not.toHaveBeenCalled()
  })
})
