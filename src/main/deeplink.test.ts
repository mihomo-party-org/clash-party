import { beforeEach, describe, expect, it, vi } from 'vitest'
import { findDeepLink, handleDeepLink } from './deeplink'
const notificationShow = vi.fn()
const addProfileItem = vi.fn()
const installRemotePlugin = vi.fn()
const loginPlugin = vi.fn()
const showErrorBoxAsync = vi.fn()

vi.mock('electron', () => ({
  Notification: class {
    show(): void {
      notificationShow()
    }
  }
}))
vi.mock('i18next', () => ({ default: { t: (key: string) => key } }))
vi.mock('./config', () => ({
  addProfileItem: (...args: unknown[]) => addProfileItem(...args)
}))
vi.mock('./resolve/plugin', () => ({
  installRemotePlugin: (...args: unknown[]) => installRemotePlugin(...args),
  loginPlugin: (...args: unknown[]) => loginPlugin(...args)
}))
vi.mock('./window', () => ({ mainWindow: null }))
vi.mock('./utils/init', () => ({
  showErrorBoxAsync: (...args: unknown[]) => showErrorBoxAsync(...args)
}))

beforeEach(() => {
  notificationShow.mockReset()
  addProfileItem.mockReset().mockResolvedValue(undefined)
  installRemotePlugin.mockReset().mockResolvedValue({ id: 'plugin-id' })
  loginPlugin.mockReset().mockResolvedValue(undefined)
  showErrorBoxAsync.mockReset()
})

describe('findDeepLink', () => {
  it('finds a supported scheme anywhere in the command line', () => {
    expect(findDeepLink(['app', '--flag', 'clash://install-config?url=x'])).toBe(
      'clash://install-config?url=x'
    )
    expect(findDeepLink(['app', 'MIHOMO://install-plugin?url=x'])).toBe(
      'MIHOMO://install-plugin?url=x'
    )
  })

  it('ignores unrelated arguments', () => {
    expect(findDeepLink(['app', '--flag'])).toBeUndefined()
  })
})

describe('install-plugin deep link', () => {
  it('downloads, installs and starts login', async () => {
    const remoteUrl = 'https://provider.example/app.cpx?channel=stable'
    await handleDeepLink(`clash://install-plugin?url=${encodeURIComponent(remoteUrl)}`)

    expect(installRemotePlugin).toHaveBeenCalledWith(remoteUrl)
    expect(loginPlugin).toHaveBeenCalledWith('plugin-id')
    expect(notificationShow).toHaveBeenCalledTimes(2)
    expect(showErrorBoxAsync).not.toHaveBeenCalled()
  })

  it('reports an install failure and does not start login', async () => {
    installRemotePlugin.mockRejectedValue(new Error('bad descriptor'))
    await handleDeepLink('mihomo://install-plugin?url=https%3A%2F%2Fprovider.example%2Fapp.cpx')

    expect(loginPlugin).not.toHaveBeenCalled()
    expect(showErrorBoxAsync).toHaveBeenCalledWith(
      'plugins.installFailed',
      expect.stringContaining('bad descriptor')
    )
  })

  it('keeps the installed plugin when login fails and reports the login error', async () => {
    loginPlugin.mockRejectedValue(new Error('PLUGIN_LOGIN_FAILED'))
    await handleDeepLink('clash://install-plugin?url=https%3A%2F%2Fprovider.example%2Fapp.cpx')

    expect(installRemotePlugin).toHaveBeenCalledOnce()
    expect(notificationShow).toHaveBeenCalledOnce()
    expect(showErrorBoxAsync).toHaveBeenCalledWith(
      'plugins.loginFailed',
      expect.stringContaining('PLUGIN_LOGIN_FAILED')
    )
  })

  it('requires the url parameter', async () => {
    await handleDeepLink('clash://install-plugin')
    expect(installRemotePlugin).not.toHaveBeenCalled()
    expect(showErrorBoxAsync).toHaveBeenCalledWith(
      'plugins.installFailed',
      expect.stringContaining('profiles.error.urlParamMissing')
    )
  })
})
