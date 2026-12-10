import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { SortableContext } from '@dnd-kit/sortable'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as chromeRequest from '../utils/chromeRequest'
import { getControledMihomoConfig } from './controledMihomo'
import {
  addOverrideItem,
  getOverride,
  getOverrideConfig,
  getOverrideItem,
  setOverrideConfig,
  updateOverrideItem
} from './override'

void React

let testDir = ''

vi.mock('../utils/dirs', () => ({
  overrideConfigPath: () => join(testDir, 'override.yaml'),
  overridePath: (id: string, ext: string) => join(testDir, `${id}.${ext}`)
}))
vi.mock('../utils/chromeRequest', () => ({ get: vi.fn() }))
vi.mock('./controledMihomo', () => ({ getControledMihomoConfig: vi.fn() }))

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), 'clash-party-override-test-'))
})

afterEach(() => {
  rmSync(testDir, { recursive: true, force: true })
})

function writeConfig(id: string): void {
  writeFileSync(
    join(testDir, 'override.yaml'),
    `items:\n  - id: ${id}\n    name: Existing override\n    type: local\n    ext: js\n    updated: 0\n`
  )
}

describe('legacy numeric override IDs', () => {
  it.each([
    ['.inf', 'Infinity'],
    ['-.inf', '-Infinity'],
    ['.nan', 'NaN'],
    ['123456', '123456'],
    ['19e86409178', 'Infinity'],
    ['"19e86409178"', '19e86409178']
  ])('keeps %s usable after JSON transport', async (yamlId, expectedId) => {
    writeConfig(yamlId)
    const config = await getOverrideConfig(true)
    // SortableContext probes object IDs with `in`; null would throw here.
    const parsed = JSON.parse(JSON.stringify(config)) as { items: Array<{ id: string }> }
    const ids = parsed.items.map((item) => item.id)
    expect(() =>
      renderToString(<SortableContext items={ids}>{null}</SortableContext>)
    ).not.toThrow()
    expect(config.items[0].id).toBe(expectedId)
    expect((await getOverrideItem(expectedId))?.name).toBe('Existing override')
  })

  it('matches and persists the same ID during a queued update', async () => {
    writeConfig('.inf')
    const { items } = await getOverrideConfig(true)
    await updateOverrideItem({ ...items[0], global: true })
    const saved = await getOverrideConfig(true)
    expect(saved.items).toEqual([{ ...items[0], global: true }])
    expect(readFileSync(join(testDir, 'override.yaml'), 'utf8')).toContain('id: Infinity')
  })

  it('preserves access to the existing override file', async () => {
    writeConfig('.inf')
    writeFileSync(join(testDir, 'Infinity.js'), 'function main(config) { return config }')
    const { items } = await getOverrideConfig(true)
    expect(await getOverride(items[0].id, items[0].ext)).toContain('function main')
  })

  it('normalizes IDs before the setter JSON clone', async () => {
    writeConfig('.inf')
    const { items } = await getOverrideConfig(true)
    await setOverrideConfig({ items: [{ ...items[0], id: Infinity as unknown as string }] })
    expect((await getOverrideConfig(true)).items[0].id).toBe('Infinity')
  })
})

describe('remote override download (#431)', () => {
  const get = vi.mocked(chromeRequest.get)
  const url = 'https://raw.githubusercontent.com/example/override.js'

  beforeEach(async () => {
    writeFileSync(join(testDir, 'override.yaml'), 'items: []\n')
    await getOverrideConfig(true)
    get.mockReset()
    vi.mocked(getControledMihomoConfig).mockResolvedValue({ 'mixed-port': 7890 })
  })

  const response = (status: number, data = ''): chromeRequest.Response => ({
    status,
    statusText: '',
    url,
    data,
    headers: {}
  })
  const ok = response(200, 'function main(config) { return config }')

  it('downloads through the local proxy first', async () => {
    get.mockResolvedValue(ok)

    await addOverrideItem({ id: 'remote', type: 'remote', ext: 'js', url })

    expect(get).toHaveBeenCalledOnce()
    expect(get.mock.calls[0][1]?.proxy).toEqual({ protocol: 'http', host: '127.0.0.1', port: 7890 })
    expect(await getOverride('remote', 'js')).toBe(ok.data)
  })

  it('downloads directly when the core is not running', async () => {
    get
      .mockRejectedValueOnce(new Error('net::ERR_PROXY_CONNECTION_FAILED'))
      .mockResolvedValueOnce(ok)

    await addOverrideItem({ id: 'remote', type: 'remote', ext: 'js', url })

    expect(get).toHaveBeenCalledTimes(2)
    expect(get.mock.calls[1][1]?.proxy).toBe(false)
    expect(await getOverride('remote', 'js')).toBe(ok.data)
  })

  it('downloads directly when the selected node fails', async () => {
    get.mockResolvedValueOnce(response(502)).mockResolvedValueOnce(ok)

    await addOverrideItem({ id: 'remote', type: 'remote', ext: 'js', url })

    expect(get.mock.calls[1][1]?.proxy).toBe(false)
    expect(await getOverride('remote', 'js')).toBe(ok.data)
  })

  it('does not retry an address that does not exist', async () => {
    get.mockResolvedValue(response(404, 'Not Found'))

    await expect(addOverrideItem({ id: 'remote', type: 'remote', ext: 'js', url })).rejects.toThrow(
      'status 404'
    )
    expect(get).toHaveBeenCalledOnce()
  })

  it('reports the proxy error when the direct download fails too', async () => {
    get
      .mockRejectedValueOnce(new Error('net::ERR_PROXY_CONNECTION_FAILED'))
      .mockRejectedValueOnce(new Error('net::ERR_CONNECTION_TIMED_OUT'))

    await expect(addOverrideItem({ id: 'remote', type: 'remote', ext: 'js', url })).rejects.toThrow(
      'ERR_PROXY_CONNECTION_FAILED'
    )
  })
})
