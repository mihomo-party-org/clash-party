import { createHash } from 'crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resolveProxyProviderPaths,
  startProxyProviderWatcher,
  stopProxyProviderWatcher
} from './providerWatcher'

const h = vi.hoisted(() => ({
  events: [] as string[],
  workDir: '',
  getAppConfig: vi.fn(),
  getProfileConfig: vi.fn(),
  getRuntimeConfig: vi.fn()
}))

vi.mock('../config', () => ({ getAppConfig: h.getAppConfig, getProfileConfig: h.getProfileConfig }))
vi.mock('../utils/dirs', () => ({
  mihomoWorkDir: () => h.workDir,
  mihomoProfileWorkDir: (id?: string) => path.join(h.workDir, id || 'default')
}))
vi.mock('../window', () => ({
  mainWindow: {
    isDestroyed: () => false,
    webContents: { send: (channel: string) => h.events.push(channel) }
  }
}))
vi.mock('./factory', () => ({ getRuntimeConfig: h.getRuntimeConfig }))

const md5 = (value: string): string => createHash('md5').update(value).digest('hex')

beforeEach(() => {
  h.workDir = mkdtempSync(path.join(os.tmpdir(), 'provider-watcher-test-'))
  h.events.length = 0
  h.getAppConfig.mockReset().mockResolvedValue({ diffWorkDir: false })
  h.getProfileConfig.mockReset().mockResolvedValue({ current: 'p1' })
  h.getRuntimeConfig.mockReset().mockResolvedValue({})
  stopProxyProviderWatcher()
})

afterEach(() => {
  stopProxyProviderWatcher()
  if (h.workDir) rmSync(h.workDir, { recursive: true, force: true })
})

describe('providerWatcher', () => {
  it('resolves http md5 and relative/absolute paths, skipping inline/invalid and deduplicating', () => {
    const workDir = path.join(os.tmpdir(), 'clash-work')
    const absPath = path.join(os.tmpdir(), 'external', 'custom.yaml')
    const url = 'https://example.com/sub?token=1'
    const runtime = {
      'proxy-providers': {
        HttpDefault: { type: 'http', url },
        HttpRel: { type: 'http', url: 'https://example.com/2', path: './providers/sub.yaml' },
        FileRel: { type: 'file', path: 'providers/sub.yaml' },
        FileAbs: { type: 'file', path: absPath },
        Inline: { type: 'inline', payload: [] },
        BlankUrl: { type: 'http', url: '   ' },
        Bad: 'bad'
      }
    } as unknown as IMihomoConfig

    expect(resolveProxyProviderPaths(runtime, workDir)).toEqual([
      path.join(workDir, 'proxies', md5(url)),
      path.resolve(workDir, 'providers/sub.yaml'),
      path.resolve(workDir, absPath)
    ])
  })

  it('broadcasts groupsUpdated and proxyProvidersUpdated on cache creation and change', async () => {
    const url = 'https://example.com/airport'
    const cacheFile = path.join(h.workDir, 'proxies', md5(url))
    h.getRuntimeConfig.mockResolvedValue({ 'proxy-providers': { Airport: { type: 'http', url } } })

    await startProxyProviderWatcher()
    mkdirSync(path.dirname(cacheFile), { recursive: true })
    writeFileSync(cacheFile, 'proxies:\n  - name: First\n')
    await vi.waitFor(() => expect(h.events).toEqual(['groupsUpdated', 'proxyProvidersUpdated']), {
      timeout: 3000
    })

    h.events.length = 0
    writeFileSync(cacheFile, 'proxies:\n  - name: Updated\n')
    await vi.waitFor(() => expect(h.events).toEqual(['groupsUpdated', 'proxyProvidersUpdated']), {
      timeout: 3000
    })
  })

  it('stops broadcasting events after stopProxyProviderWatcher', async () => {
    const cacheFile = path.join(h.workDir, 'providers', 'sub.yaml')
    mkdirSync(path.dirname(cacheFile), { recursive: true })
    writeFileSync(cacheFile, 'proxies:\n  - name: Old\n')
    h.getRuntimeConfig.mockResolvedValue({
      'proxy-providers': { Airport: { type: 'file', path: 'providers/sub.yaml' } }
    })

    await startProxyProviderWatcher()
    stopProxyProviderWatcher()
    writeFileSync(cacheFile, 'proxies:\n  - name: New\n')
    await new Promise((resolve) => setTimeout(resolve, 350))
    expect(h.events).toEqual([])
  })
})
