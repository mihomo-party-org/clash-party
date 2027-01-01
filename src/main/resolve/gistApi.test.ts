import { beforeEach, describe, expect, it, vi } from 'vitest'
import { uploadRuntimeConfig } from './gistApi'

const h = vi.hoisted(() => ({
  getControledMihomoConfig: vi.fn(),
  chromeGet: vi.fn(),
  chromePost: vi.fn(),
  chromePatch: vi.fn()
}))

vi.mock('electron', () => ({ dialog: {} }))
vi.mock('../config/app', () => ({ getAppConfig: async () => ({ githubToken: 'token' }) }))
vi.mock('../config/controledMihomo', () => ({
  getControledMihomoConfig: h.getControledMihomoConfig
}))
vi.mock('../core/factory', () => ({ getRuntimeConfigStr: async () => 'mode: rule\n' }))
vi.mock('../utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))
vi.mock('../utils/chromeRequest', () => ({
  get: h.chromeGet,
  post: h.chromePost,
  patch: h.chromePatch
}))

const syncedGist = { id: 'gist-id', description: 'Auto Synced Clash Party Runtime Config' }
const localProxy = (port: number) => ({ protocol: 'http', host: '127.0.0.1', port })

beforeEach(() => {
  vi.resetAllMocks()
  h.chromePost.mockResolvedValue({ status: 201, data: {} })
  h.chromePatch.mockResolvedValue({ status: 200, data: {} })
})

describe('Gist sync proxy port', () => {
  describe.each([
    {
      name: 'uses the HTTP port when the mixed port is off',
      ports: { 'mixed-port': 0, 'socks-port': 0, port: 7892 },
      proxy: localProxy(7892)
    },
    {
      name: 'connects directly when no port is enabled',
      ports: { 'mixed-port': 0, 'socks-port': 0, port: 0 },
      proxy: false
    },
    {
      name: 'uses the mixed port when it is on',
      ports: { 'mixed-port': 7890, 'socks-port': 0, port: 7892 },
      proxy: localProxy(7890)
    }
  ])('$name', ({ ports, proxy }) => {
    beforeEach(() => {
      h.getControledMihomoConfig.mockResolvedValue(ports)
    })

    it('when creating the gist', async () => {
      h.chromeGet.mockResolvedValue({ status: 200, data: [] })

      await uploadRuntimeConfig()

      expect(h.chromePatch).not.toHaveBeenCalled()
      expect(h.chromePost).toHaveBeenCalledTimes(1)
      const proxies = [h.chromeGet.mock.calls[0][1].proxy, h.chromePost.mock.calls[0][2].proxy]
      expect(proxies).toEqual([proxy, proxy])
    })

    it('when updating the existing gist', async () => {
      h.chromeGet.mockResolvedValue({ status: 200, data: [syncedGist] })

      await uploadRuntimeConfig()

      expect(h.chromePost).not.toHaveBeenCalled()
      expect(h.chromePatch).toHaveBeenCalledTimes(1)
      const proxies = [h.chromeGet.mock.calls[0][1].proxy, h.chromePatch.mock.calls[0][2].proxy]
      expect(proxies).toEqual([proxy, proxy])
    })
  })
})
