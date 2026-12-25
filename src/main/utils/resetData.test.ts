import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { requestDataReset, resetDataIfRequested } from './resetData'

let dir = ''

vi.mock('electron', () => ({ app: { getPath: () => join(dir, 'cache') } }))
vi.mock('./dirs', () => ({ dataDir: () => dir }))

describe('reset application data (#820)', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'clash party reset '))
    mkdirSync(join(dir, 'profiles'))
    writeFileSync(join(dir, 'profiles', 'a.yaml'), 'proxies: []')
    writeFileSync(join(dir, 'config.yaml'), 'core: mihomo')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('keeps the data when no reset was requested', () => {
    expect(resetDataIfRequested()).toEqual([])
    expect(readdirSync(dir).sort()).toEqual(['config.yaml', 'profiles'])
  })

  it('deletes nothing until the next launch', () => {
    requestDataReset()
    expect(existsSync(join(dir, 'config.yaml'))).toBe(true)
  })

  it('clears the data once and keeps the instance lock', () => {
    writeFileSync(join(dir, 'lockfile'), '')
    requestDataReset()

    expect(resetDataIfRequested()).toEqual([])
    expect(readdirSync(dir).sort()).toEqual(['cache', 'lockfile'])

    writeFileSync(join(dir, 'config.yaml'), 'core: mihomo')
    resetDataIfRequested()
    expect(existsSync(join(dir, 'config.yaml'))).toBe(true)
  })
})
