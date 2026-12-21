import { systemPreferences } from 'electron'
import { mainWindow } from '../window'

let subscription: number | undefined

// With "show traffic in the menu bar" on macOS, the renderer draws the tray image. In "Auto"
// text color mode, getTrayTrafficStyle reads the system appearance only when the renderer asks,
// and it only asked when the proxy or TUN state changed. After a Light/Dark switch (including the
// automatic one in the evening) the text kept the old color, e.g. black on a dark menu bar (#2196).
// Tell the renderer when the system appearance changes so it redraws the icon.
export function watchMenuBarAppearance(): void {
  if (process.platform !== 'darwin' || subscription !== undefined) return
  subscription = systemPreferences.subscribeNotification(
    'AppleInterfaceThemeChangedNotification',
    () => {
      mainWindow?.webContents.send('menuBarAppearanceChanged')
    }
  )
}
