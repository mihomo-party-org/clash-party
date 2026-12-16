import { getPlatform, getVersion } from './ipc'
// const originError = console.error
// const originWarn = console.warn
// console.error = function (...args: any[]): void {
//   if (typeof args[0] === 'string' && args[0].includes('validateDOMNesting')) {
//     return
//   }
//   originError.call(console, args)
// }
// console.warn = function (...args): void {
//   if (typeof args[0] === 'string' && args[0].includes('aria-label')) {
//     return
//   }
//   originWarn.call(console, args)
// }

export let platform: NodeJS.Platform =
  (typeof window !== 'undefined' &&
    (window.electron?.process?.platform as NodeJS.Platform | undefined)) ||
  'win32'
export let version = ''

export async function init(): Promise<void> {
  try {
    platform = await getPlatform()
  } catch (err) {
    console.error('Failed to get platform:', err)
  }
  try {
    version = await getVersion()
  } catch (err) {
    console.error('Failed to get version:', err)
  }
}
