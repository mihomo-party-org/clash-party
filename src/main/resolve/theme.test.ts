import { beforeEach, describe, expect, it, vi } from 'vitest'

interface FakeThemeWindow {
  webContents: {
    insertCSS: ReturnType<typeof vi.fn>
    removeInsertedCSS: ReturnType<typeof vi.fn>
  }
}

const h = vi.hoisted(() => ({
  existsSync: vi.fn<(filePath: string) => boolean>(),
  readFile: vi.fn<(filePath: string, encoding: string) => Promise<string>>(),
  mainWindow: null as FakeThemeWindow | null,
  floatingWindow: null as FakeThemeWindow | null
}))

vi.mock('fs', () => ({
  existsSync: h.existsSync
}))
vi.mock('fs/promises', () => ({
  copyFile: vi.fn(),
  readdir: vi.fn(),
  readFile: h.readFile
}))
vi.mock('adm-zip', () => ({
  default: vi.fn()
}))
vi.mock('i18next', () => ({
  t: (key: string) => key
}))
vi.mock('../utils/dirs', () => ({
  themesDir: () => '/mock/themes'
}))
vi.mock('../utils/chromeRequest', () => ({
  get: vi.fn()
}))
vi.mock('../config', () => ({
  getControledMihomoConfig: vi.fn()
}))
vi.mock('../utils/safeFile', () => ({
  atomicWriteFile: vi.fn()
}))
vi.mock('../window', () => ({
  get mainWindow() {
    return h.mainWindow
  }
}))
vi.mock('./floatingWindow', () => ({
  get floatingWindow() {
    return h.floatingWindow
  }
}))

function createFakeThemeWindow(): FakeThemeWindow {
  return {
    webContents: {
      insertCSS: vi.fn<(css: string) => Promise<string>>(),
      removeInsertedCSS: vi.fn<(key: string) => Promise<void>>()
    }
  }
}

describe('applyTheme', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.resetAllMocks()
    h.existsSync.mockReturnValue(true)
    h.readFile.mockResolvedValue(':root { --bg: #111; }')
    h.mainWindow = createFakeThemeWindow()
    h.floatingWindow = null
  })

  it('skips removeInsertedCSS on initial applyTheme when insertedCSSKeyMain is empty', async () => {
    const win = createFakeThemeWindow()
    win.webContents.insertCSS.mockResolvedValue('css-key-initial')
    h.mainWindow = win

    const { applyTheme } = await import('./theme')
    await applyTheme('dark.css')

    expect(win.webContents.removeInsertedCSS).not.toHaveBeenCalled()
    expect(win.webContents.insertCSS).toHaveBeenCalledTimes(1)
    expect(win.webContents.insertCSS).toHaveBeenCalledWith(':root { --bg: #111; }')
  })

  it('also skips removeInsertedCSS when previous insertCSS returned an empty string key', async () => {
    const win = createFakeThemeWindow()
    win.webContents.insertCSS.mockResolvedValueOnce('').mockResolvedValueOnce('css-key-2')
    h.mainWindow = win

    const { applyTheme } = await import('./theme')
    await applyTheme('first.css')
    await applyTheme('second.css')

    expect(win.webContents.removeInsertedCSS).not.toHaveBeenCalled()
    expect(win.webContents.insertCSS).toHaveBeenCalledTimes(2)
  })

  it('ignores stale insertedCSSKeyMain removal errors after mainWindow reload/recreate and updates the key', async () => {
    const win = createFakeThemeWindow()
    win.webContents.insertCSS
      .mockResolvedValueOnce('stale-css-key')
      .mockResolvedValueOnce('reloaded-css-key')
      .mockResolvedValueOnce('next-css-key')
    h.readFile
      .mockResolvedValueOnce(':root { --theme: dark; }')
      .mockResolvedValueOnce(':root { --theme: light; }')
      .mockResolvedValueOnce(':root { --theme: ocean; }')
    h.mainWindow = win

    const { applyTheme } = await import('./theme')
    await applyTheme('dark.css')
    expect(win.webContents.removeInsertedCSS).not.toHaveBeenCalled()

    win.webContents.removeInsertedCSS.mockRejectedValueOnce(
      new Error('Failed to remove CSS: invalid key after reload')
    )

    await expect(applyTheme('light.css')).resolves.toBeUndefined()

    expect(win.webContents.removeInsertedCSS).toHaveBeenCalledTimes(1)
    expect(win.webContents.removeInsertedCSS).toHaveBeenCalledWith('stale-css-key')
    expect(win.webContents.insertCSS).toHaveBeenCalledTimes(2)
    expect(win.webContents.insertCSS).toHaveBeenLastCalledWith(':root { --theme: light; }')

    win.webContents.removeInsertedCSS.mockResolvedValueOnce(undefined)
    await expect(applyTheme('ocean.css')).resolves.toBeUndefined()

    expect(win.webContents.removeInsertedCSS).toHaveBeenLastCalledWith('reloaded-css-key')
    expect(win.webContents.insertCSS).toHaveBeenCalledTimes(3)
  })

  it('skips initial floatingWindow removeInsertedCSS and ignores stale floating key removal errors', async () => {
    const mainWin = createFakeThemeWindow()
    const floatWin = createFakeThemeWindow()
    mainWin.webContents.insertCSS.mockResolvedValue('main-key')
    floatWin.webContents.insertCSS
      .mockResolvedValueOnce('stale-float-key')
      .mockResolvedValueOnce('fresh-float-key')
      .mockResolvedValueOnce('next-float-key')
    h.mainWindow = mainWin
    h.floatingWindow = floatWin

    const { applyTheme } = await import('./theme')
    await applyTheme('dark.css')
    expect(floatWin.webContents.removeInsertedCSS).not.toHaveBeenCalled()
    expect(floatWin.webContents.insertCSS).toHaveBeenCalledTimes(1)

    floatWin.webContents.removeInsertedCSS.mockRejectedValueOnce(
      new Error('Failed to remove floating CSS: stale key')
    )
    await expect(applyTheme('light.css')).resolves.toBeUndefined()
    expect(floatWin.webContents.removeInsertedCSS).toHaveBeenCalledWith('stale-float-key')
    expect(floatWin.webContents.insertCSS).toHaveBeenCalledTimes(2)

    floatWin.webContents.removeInsertedCSS.mockResolvedValueOnce(undefined)
    await expect(applyTheme('ocean.css')).resolves.toBeUndefined()
    expect(floatWin.webContents.removeInsertedCSS).toHaveBeenLastCalledWith('fresh-float-key')
    expect(floatWin.webContents.insertCSS).toHaveBeenCalledTimes(3)
  })
})
