import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  exec: vi.fn(),
  getAppConfig: vi.fn(),
  patchAppConfig: vi.fn(),
  post: vi.fn(),
  isOnline: vi.fn()
}))

vi.mock('child_process', () => ({ exec: mocks.exec }))
vi.mock('electron', () => ({ net: { isOnline: mocks.isOnline } }))
vi.mock('axios', () => ({ default: { post: mocks.post } }))
vi.mock('../config', () => ({
  getAppConfig: mocks.getAppConfig,
  patchAppConfig: mocks.patchAppConfig
}))

function mockNetworkSetup(dns: string): void {
  mocks.exec.mockImplementation(
    (command: string, callback: (error: null, result: { stdout: string }) => void) => {
      if (command === 'route -n get default') {
        callback(null, { stdout: '   interface: en0\n' })
        return
      }
      if (command === 'networksetup -listnetworkserviceorder') {
        callback(null, { stdout: '(1) Wi-Fi\nDevice: en0\n' })
        return
      }
      if (command === 'networksetup -getdnsservers "Wi-Fi"') {
        callback(null, { stdout: dns })
        return
      }
      throw new Error(`Unexpected command: ${command}`)
    }
  )
}

describe('macOS DNS protection', () => {
  const originalPlatform = process.platform

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    mocks.isOnline.mockReturnValue(true)
    mocks.post.mockResolvedValue({})
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform })
  })

  it('reapplies public DNS when a stale origin marker remains after shutdown', async () => {
    mockNetworkSetup("There aren't any DNS Servers set on Wi-Fi.\n")
    mocks.getAppConfig.mockResolvedValue({ originDNS: 'Empty' })
    const { setPublicDNS } = await import('./dns')

    await setPublicDNS()

    expect(mocks.post).toHaveBeenCalledWith(
      'http://localhost/dns',
      { service: 'Wi-Fi', dns: '223.5.5.5' },
      { socketPath: '/tmp/mihomo-party-helper.sock' }
    )
    expect(mocks.patchAppConfig).not.toHaveBeenCalled()
  })

  it('does not rewrite DNS when the system already has the protected resolver', async () => {
    mockNetworkSetup('223.5.5.5\n')
    mocks.getAppConfig.mockResolvedValue({ originDNS: 'Empty' })
    const { setPublicDNS } = await import('./dns')

    await setPublicDNS()

    expect(mocks.post).not.toHaveBeenCalled()
    expect(mocks.patchAppConfig).not.toHaveBeenCalled()
  })
})

describe('macOS DNS changes run one at a time (#2249)', () => {
  const originalPlatform = process.platform
  let systemDNS = ''
  let originDNS: string | undefined

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    mocks.isOnline.mockReturnValue(true)
    systemDNS = '192.168.1.1'
    originDNS = undefined
    mocks.exec.mockImplementation(
      (command: string, callback: (error: null, result: { stdout: string }) => void) => {
        if (command === 'route -n get default')
          return callback(null, { stdout: 'interface: en0\n' })
        if (command === 'networksetup -listnetworkserviceorder') {
          return callback(null, { stdout: '(1) Wi-Fi\nDevice: en0\n' })
        }
        return callback(null, { stdout: `${systemDNS}\n` })
      }
    )
    mocks.getAppConfig.mockImplementation(async () => ({ originDNS }))
    mocks.patchAppConfig.mockImplementation(async (patch: { originDNS?: string }) => {
      originDNS = patch.originDNS
    })
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform })
  })

  it('a restore requested while the public DNS is being set runs after it', async () => {
    let releaseSet: () => void = () => {}
    mocks.post.mockImplementation(async (_url: string, body: { dns: string }) => {
      if (body.dns === '223.5.5.5') await new Promise<void>((resolve) => (releaseSet = resolve))
      systemDNS = body.dns
    })
    const { setPublicDNS, recoverDNS } = await import('./dns')

    const set = setPublicDNS()
    const recover = recoverDNS()
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledOnce())
    releaseSet()
    await Promise.all([set, recover])

    expect(systemDNS).toBe('192.168.1.1')
    expect(originDNS).toBeUndefined()
  })

  it('the bounded exit restore does not wait for a stuck change longer than its budget', async () => {
    mocks.post.mockImplementation((_url: string, body: { dns: string }) => {
      if (body.dns === '223.5.5.5') return new Promise(() => {})
      systemDNS = body.dns
      return Promise.resolve({})
    })
    const { setPublicDNS, recoverDNS } = await import('./dns')

    void setPublicDNS()
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledOnce())
    const started = Date.now()
    await recoverDNS({ force: true, timeout: 50 })

    expect(Date.now() - started).toBeLessThan(1000)
    expect(mocks.post).toHaveBeenLastCalledWith(
      'http://localhost/dns',
      { service: 'Wi-Fi', dns: '192.168.1.1' },
      { socketPath: '/tmp/mihomo-party-helper.sock', timeout: 50 }
    )
  })
})
