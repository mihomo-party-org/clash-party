import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'fs'
import path from 'path'
import { app } from 'electron'
import { dataDir } from './dirs'

const resetMarker = '.reset-on-next-launch'
// 当前实例的单实例锁文件，删掉后会允许再开一个实例
const instanceLockFiles = new Set([
  'SingletonLock',
  'SingletonCookie',
  'SingletonSocket',
  'lockfile'
])

// 退出时停止内核、恢复系统代理最多要 5 秒，期间数据目录仍在使用，所以只做标记，由重启后的实例删除
export function requestDataReset(): void {
  writeFileSync(path.join(dataDir(), resetMarker), '')
}

// 必须在拿到单实例锁之后、读取任何配置之前调用。返回未能删除的条目
export function resetDataIfRequested(): string[] {
  const dir = dataDir()
  const marker = path.join(dir, resetMarker)
  if (!existsSync(marker)) return []

  // 先删标记：标记删不掉时直接抛错，避免以后每次启动都清空数据
  rmSync(marker)
  const failed: string[] = []
  for (const entry of readdirSync(dir)) {
    if (instanceLockFiles.has(entry)) continue
    try {
      rmSync(path.join(dir, entry), { recursive: true, force: true, maxRetries: 5 })
    } catch (error) {
      failed.push(`${entry}: ${error}`)
    }
  }
  mkdirSync(app.getPath('sessionData'), { recursive: true })
  return failed
}
