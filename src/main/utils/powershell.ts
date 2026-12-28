import { execFile } from 'child_process'
import { promisify } from 'util'

// 仅 PS 3.0+ 写入 \3\ 键（\1\ 键恒为 2.0，不可用）。
async function readInstalledMajorVersion(): Promise<number | null> {
  try {
    const { stdout } = await promisify(execFile)(
      'reg',
      [
        'query',
        'HKLM\\SOFTWARE\\Microsoft\\PowerShell\\3\\PowerShellEngine',
        '/v',
        'PowerShellVersion'
      ],
      { encoding: 'utf8', timeout: 5000, windowsHide: true }
    )
    const version = stdout.match(/PowerShellVersion\s+REG_\w+\s+([^\s]+)/)?.[1]
    const major = version ? parseInt(version.split('.')[0], 10) : NaN
    return isNaN(major) ? null : major
  } catch (error) {
    // 退出码 1 = 键不存在（Win7 仅 PS 2.0）；超时被杀或其他异常视为未知，不阻断。
    const err = error as { killed?: boolean; code?: number | string }
    return !err.killed && err.code === 1 ? 2 : null
  }
}

// 应用实际调用的是 PATH 里的 powershell，可能是没有写注册表的便携版
async function readCommandMajorVersion(): Promise<number | null> {
  try {
    const { stdout } = await promisify(execFile)(
      'powershell',
      ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'],
      { encoding: 'utf8', timeout: 10000, windowsHide: true }
    )
    const major = parseInt(stdout.trim(), 10)
    return isNaN(major) ? null : major
  } catch {
    return null
  }
}

export async function getWindowsPowerShellMajorVersion(): Promise<number | null> {
  const installed = await readInstalledMajorVersion()
  // 启动 powershell 较慢，只在注册表版本过低时才运行
  if (installed === null || installed >= 5) return installed
  return (await readCommandMajorVersion()) ?? installed
}
