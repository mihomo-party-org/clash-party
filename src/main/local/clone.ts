import { deserialize, serialize } from 'v8'

export function cloneLocal<T>(value: T): T {
  // Electron 22 on Windows 7 embeds Node 16 without structuredClone.
  if (typeof structuredClone === 'function') return structuredClone(value)
  return deserialize(serialize(value))
}
