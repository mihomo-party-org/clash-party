import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getPlatform: vi.fn<() => Promise<NodeJS.Platform>>(),
  getVersion: vi.fn<() => Promise<string>>()
}))

vi.mock('./ipc', () => ({
  getPlatform: mocks.getPlatform,
  getVersion: mocks.getVersion
}))

function setWindowPlatform(platform?: NodeJS.Platform): void {
  vi.stubGlobal('window', {
    electron: platform ? { process: { platform } } : undefined
  })
}

function clearWindow(): void {
  vi.unstubAllGlobals()
  Reflect.deleteProperty(globalThis, 'window')
}

describe('renderer init', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.resetAllMocks()
    clearWindow()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    clearWindow()
  })

  it('synchronously reads initial platform from window.electron.process.platform when available', async () => {
    setWindowPlatform('darwin')

    const initModule = await import('./init')

    expect(initModule.platform).toBe('darwin')
    expect(initModule.version).toBe('')
  })

  it('falls back to win32 and empty version at module load when window or window.electron is absent across host platforms', async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
    try {
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })

      const withoutWindow = await import('./init')
      expect(typeof window).toBe('undefined')
      expect(withoutWindow.platform).toBe('win32')
      expect(withoutWindow.version).toBe('')

      vi.resetModules()
      setWindowPlatform(undefined)
      const withoutElectronBridge = await import('./init')
      expect(withoutElectronBridge.platform).toBe('win32')
      expect(withoutElectronBridge.version).toBe('')
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(process, 'platform', originalDescriptor)
      }
    }
  })

  it('updates platform and version when getPlatform and getVersion resolve', async () => {
    setWindowPlatform('win32')
    mocks.getPlatform.mockResolvedValue('linux')
    mocks.getVersion.mockResolvedValue('2.0.5')

    const initModule = await import('./init')
    await expect(initModule.init()).resolves.toBeUndefined()

    expect(initModule.platform).toBe('linux')
    expect(initModule.version).toBe('2.0.5')
  })

  it('resolves without throwing and preserves initial platform when getPlatform rejects', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    setWindowPlatform('darwin')
    const platformErr = new Error('ipc getPlatform failed')
    mocks.getPlatform.mockRejectedValue(platformErr)
    mocks.getVersion.mockResolvedValue('2.0.5')

    const initModule = await import('./init')
    await expect(initModule.init()).resolves.toBeUndefined()

    expect(initModule.platform).toBe('darwin')
    expect(initModule.version).toBe('2.0.5')
    expect(errorSpy).toHaveBeenCalledWith('Failed to get platform:', platformErr)
  })

  it('resolves without throwing and preserves updated platform when getVersion rejects', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const versionErr = new Error('ipc getVersion failed')
    mocks.getPlatform.mockResolvedValue('linux')
    mocks.getVersion.mockRejectedValue(versionErr)

    const initModule = await import('./init')
    await expect(initModule.init()).resolves.toBeUndefined()

    expect(initModule.platform).toBe('linux')
    expect(initModule.version).toBe('')
    expect(errorSpy).toHaveBeenCalledWith('Failed to get version:', versionErr)
  })

  it('resolves without throwing and retains safe fallback values when both IPC calls reject', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.getPlatform.mockRejectedValue(new Error('platform timeout'))
    mocks.getVersion.mockRejectedValue(new Error('version timeout'))

    const initModule = await import('./init')
    await expect(initModule.init()).resolves.toBeUndefined()

    expect(initModule.platform).toBe('win32')
    expect(initModule.version).toBe('')
    expect(errorSpy).toHaveBeenCalledTimes(2)
  })
})
