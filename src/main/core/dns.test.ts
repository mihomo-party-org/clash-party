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
      { socketPath: '/tmp/mihomo-party-helper.sock', signal: expect.any(AbortSignal) }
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

  it('the exit restore cancels a public DNS request that is still in flight', async () => {
    let finishLate = (): void => {}
    let setSignal: AbortSignal | undefined
    mocks.post.mockImplementation(
      (_url: string, body: { dns: string }, config: { signal?: AbortSignal }) => {
        if (body.dns !== '223.5.5.5') {
          systemDNS = body.dns
          return Promise.resolve({})
        }
        setSignal = config.signal
        return new Promise((resolve, reject) => {
          config.signal?.addEventListener('abort', () => reject(new Error('canceled')))
          // the helper only gets to a request that is still wanted
          finishLate = () => {
            if (config.signal?.aborted) return
            systemDNS = body.dns
            resolve({})
          }
        })
      }
    )
    const { setPublicDNS, recoverDNS } = await import('./dns')

    const set = setPublicDNS()
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledOnce())
    await recoverDNS({ force: true, timeout: 50 })
    finishLate()
    await set

    expect(setSignal?.aborted).toBe(true)
    expect(systemDNS).toBe('192.168.1.1')
    expect(originDNS).toBeUndefined()
  })

  it('a public DNS change that has not been written when the exit restore starts is dropped', async () => {
    let releaseRead = (): void => {}
    let reads = 0
    mocks.exec.mockImplementation(
      (command: string, callback: (error: null, result: { stdout: string }) => void) => {
        if (command === 'route -n get default')
          return callback(null, { stdout: 'interface: en0\n' })
        if (command === 'networksetup -listnetworkserviceorder') {
          return callback(null, { stdout: '(1) Wi-Fi\nDevice: en0\n' })
        }
        // the change's first look at the current DNS is slow
        if (reads++ === 0) {
          releaseRead = () => callback(null, { stdout: `${systemDNS}\n` })
          return
        }
        return callback(null, { stdout: `${systemDNS}\n` })
      }
    )
    mocks.post.mockImplementation(async (_url: string, body: { dns: string }) => {
      systemDNS = body.dns
    })
    const { setPublicDNS, recoverDNS } = await import('./dns')

    const set = setPublicDNS()
    await vi.waitFor(() => expect(reads).toBe(1))
    await recoverDNS({ force: true, timeout: 50 })
    releaseRead()
    await set

    expect(mocks.post).not.toHaveBeenCalled()
    expect(systemDNS).toBe('192.168.1.1')
    expect(originDNS).toBeUndefined()
  })

  it('the exit restore ends a pending administrator prompt for the public DNS', async () => {
    let approveLate = (): void => {}
    let promptSignal: AbortSignal | undefined
    mocks.post.mockRejectedValue(new Error('helper not available'))
    mocks.exec.mockImplementation((command: string, ...rest: unknown[]) => {
      // exec(command, callback) or exec(command, options, callback)
      const callback = rest.pop() as (error: Error | null, result?: unknown) => void
      const options = (rest[0] ?? {}) as { signal?: AbortSignal }
      if (command === 'route -n get default') return callback(null, { stdout: 'interface: en0\n' })
      if (command === 'networksetup -listnetworkserviceorder') {
        return callback(null, { stdout: '(1) Wi-Fi\nDevice: en0\n' })
      }
      if (command.startsWith('osascript')) {
        promptSignal = options.signal
        options.signal?.addEventListener('abort', () => callback(new Error('aborted')))
        // the user types the password after the app has quit
        approveLate = () => {
          if (options.signal?.aborted) return
          systemDNS = '223.5.5.5'
          callback(null, { stdout: '' })
        }
        return
      }
      return callback(null, { stdout: `${systemDNS}\n` })
    })
    const { setPublicDNS, recoverDNS } = await import('./dns')

    const set = setPublicDNS()
    await vi.waitFor(() =>
      expect(mocks.exec.mock.calls.some(([command]) => command.startsWith('osascript'))).toBe(true)
    )
    // the helper is not available, so the restore itself fails and the origin stays recorded
    await expect(recoverDNS({ force: true, timeout: 50 })).rejects.toThrow('helper not available')
    approveLate()
    await set

    expect(promptSignal?.aborted).toBe(true)
    expect(systemDNS).toBe('192.168.1.1')
  })
})
