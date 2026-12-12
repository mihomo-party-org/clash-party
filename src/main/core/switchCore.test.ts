import { beforeEach, describe, expect, it, vi } from 'vitest'
import { configureRemoteCore, getRemoteCore } from './remoteCore'
import { switchCore } from './switchCore'

const h = vi.hoisted(() => ({
  apply: vi.fn(),
  check: vi.fn(),
  save: vi.fn(),
  sysProxy: vi.fn(),
  services: vi.fn()
}))
vi.mock('../config', () => ({
  getAppConfig: async () => ({ sysProxy: { enable: true } }),
  patchAppConfig: h.save
}))
vi.mock('./manager', () => ({ replaceCore: h.apply }))
vi.mock('./remoteProxy', () => ({ checkRemoteTarget: h.check }))
vi.mock('../sys/sysproxy', () => ({ triggerSysProxy: h.sysProxy }))
vi.mock('../utils/init', () => ({ setLocalServicesEnabled: h.services }))
vi.mock('../utils/logger', () => ({ managerLogger: { warn: vi.fn() } }))
vi.mock('./permissions', () => ({
  getSessionAdminStatus: () => true,
  checkHighPrivilegeCore: async () => false
}))

const nas = { enabled: true, url: 'http://192.168.1.5:9090', proxyPort: 7890, secret: 'saved' }

beforeEach(() => {
  vi.resetAllMocks()
  h.services.mockResolvedValue(undefined)
  configureRemoteCore(undefined)
  h.apply.mockImplementation(configureRemoteCore)
})

describe('switchCore', () => {
  it('keeps the previous target when the NAS is offline', async () => {
    h.check.mockRejectedValueOnce(new Error('offline'))
    await expect(switchCore(nas)).rejects.toThrow('offline')
    expect(h.apply).not.toHaveBeenCalled()
    expect(h.save).not.toHaveBeenCalled()
  })

  it('retains the NAS details in local mode and routes the proxy before saving', async () => {
    await switchCore(nas)
    expect(getRemoteCore()?.hostname).toBe('192.168.1.5')
    expect(h.sysProxy).toHaveBeenCalledWith(true, { force: true })
    expect(h.sysProxy.mock.invocationCallOrder[0]).toBeLessThan(h.save.mock.invocationCallOrder[0])
    await switchCore({ ...nas, enabled: false })
    expect(getRemoteCore()).toBeUndefined()
    expect(h.save).toHaveBeenLastCalledWith({ remoteCore: { ...nas, enabled: false } })
    expect(h.services).toHaveBeenLastCalledWith(true)
  })

  it('restores the NAS client and routing after a failed local start', async () => {
    configureRemoteCore(nas)
    h.apply.mockImplementationOnce(() => {
      configureRemoteCore(undefined)
      throw new Error('port occupied')
    })
    await expect(switchCore({ ...nas, enabled: false })).rejects.toThrow('port occupied')
    expect(getRemoteCore()?.secret).toBe('saved')
    expect(h.sysProxy).toHaveBeenCalledWith(true, { force: true })
    expect(h.save).not.toHaveBeenCalled()
  })

  it('rolls back the client and proxy if saving fails', async () => {
    h.save.mockRejectedValueOnce(new Error('disk full'))
    await expect(switchCore(nas)).rejects.toThrow('disk full')
    expect(getRemoteCore()).toBeUndefined()
    expect(h.sysProxy).toHaveBeenCalledTimes(2)
    expect(h.services).toHaveBeenLastCalledWith(true)
  })

  it('refuses overlapping switches', async () => {
    const first = switchCore(nas)
    await expect(switchCore(nas)).rejects.toThrow()
    await first
    expect(h.apply).toHaveBeenCalledTimes(1)
  })
})
