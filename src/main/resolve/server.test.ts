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
  systemError: vi.fn(),
  Worker: vi.fn<(path: string, options?: { env?: Record<string, string> }) => unknown>(),
  chromeGet: vi.fn(),
  existsSync: vi.fn(),
  mkdirSync: vi.fn(),
  writeFile: vi.fn(),
  rm: vi.fn(),
  cp: vi.fn(),
  admZipExtract: vi.fn()
}))

vi.mock('http', () => ({ default: { createServer: h.httpCreateServer } }))
vi.mock('net', () => ({ default: { createServer: h.netCreateServer } }))
vi.mock('worker_threads', () => ({ Worker: h.Worker }))
vi.mock('fs', () => ({ existsSync: h.existsSync, mkdirSync: h.mkdirSync }))
vi.mock('fs/promises', () => ({ writeFile: h.writeFile, rm: h.rm, cp: h.cp }))
vi.mock('adm-zip', () => ({
  default: class {
    extractAllTo = h.admZipExtract
  }
}))
vi.mock('electron', () => ({
  nativeImage: { createFromPath: vi.fn(() => ({ toDataURL: () => 'data:image/png;base64,icon' })) }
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
vi.mock('../utils/chromeRequest', () => ({ get: h.chromeGet }))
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
  h.Worker.mockImplementation(function () {
    return {
      stdout: { pipe: vi.fn() },
      stderr: { pipe: vi.fn() },
      terminate: vi.fn()
    }
  })
  h.existsSync.mockReturnValue(false)
  h.writeFile.mockResolvedValue(undefined)
  h.rm.mockResolvedValue(undefined)
  h.cp.mockResolvedValue(undefined)
  h.chromeGet.mockResolvedValue({ data: Buffer.from('archive') })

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

describe('Sub-Store proxy port (#1572)', () => {
  beforeEach(() => {
    h.getAppConfig.mockResolvedValue({
      useSubStore: true,
      useCustomSubStore: false,
      useProxyInSubStore: true,
      subStoreHost: '127.0.0.1'
    })
  })

  it('uses the HTTP port when the mixed port is off and avoids port 0', async () => {
    h.getControledMihomoConfig.mockResolvedValue({ 'mixed-port': 0, 'socks-port': 0, port: 7892 })

    await serverModule.startSubStoreBackendServer()
    const workerEnv = h.Worker.mock.calls[0]?.[1]?.env
    expect(workerEnv).toMatchObject({
      HTTP_PROXY: 'http://127.0.0.1:7892',
      HTTPS_PROXY: 'http://127.0.0.1:7892',
      ALL_PROXY: 'http://127.0.0.1:7892'
    })

    await serverModule.downloadSubStore()
    expect(h.chromeGet).toHaveBeenCalledTimes(2)
    for (const [, options] of h.chromeGet.mock.calls) {
      expect(options).toMatchObject({
        proxy: { protocol: 'http', host: '127.0.0.1', port: 7892 }
      })
    }
  })

  it('does not inject proxy port 0 when no port is enabled', async () => {
    h.getControledMihomoConfig.mockResolvedValue({ 'mixed-port': 0, 'socks-port': 0, port: 0 })

    await serverModule.startSubStoreBackendServer()
    const workerEnv = h.Worker.mock.calls[0]?.[1]?.env
    expect(workerEnv).not.toHaveProperty('HTTP_PROXY')
    expect(workerEnv).not.toHaveProperty('HTTPS_PROXY')
    expect(workerEnv).not.toHaveProperty('ALL_PROXY')

    await serverModule.downloadSubStore()
    expect(h.chromeGet).toHaveBeenCalledTimes(2)
    for (const [, options] of h.chromeGet.mock.calls) {
      expect(options).toMatchObject({ proxy: false })
    }
  })
})
