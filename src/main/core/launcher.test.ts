import { EventEmitter } from 'events'
import path from 'path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  spawn: vi.fn(),
  writeFile: vi.fn(),
  warn: vi.fn()
}))

vi.mock('child_process', () => ({ spawn: h.spawn }))
vi.mock('fs/promises', () => ({ writeFile: h.writeFile }))
vi.mock('../utils/dirs', () => ({ dataDir: () => '/test/data' }))
vi.mock('../utils/age', () => ({
  parseAgeSecretKeys: (key?: string) => (key ? [key.trim()] : [])
}))
vi.mock('../utils/logger', () => ({
  managerLogger: { info: vi.fn(), warn: h.warn, error: vi.fn() }
}))
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>()
  return { ...actual, default: { ...actual, setPriority: vi.fn() } }
})

interface FakeChild extends EventEmitter {
  pid: number
  killed: boolean
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  stdout: EventEmitter
  stderr: EventEmitter
  stdin: EventEmitter & { unref: () => void; destroy: () => void }
  kill: ReturnType<typeof vi.fn>
  unref: ReturnType<typeof vi.fn>
}

function makeChild(pid: number, exitOnKill = true): FakeChild {
  const proc = new EventEmitter() as FakeChild
  proc.pid = pid
  proc.killed = false
  proc.exitCode = null
  proc.signalCode = null
  proc.stdout = new EventEmitter()
  proc.stderr = new EventEmitter()
  proc.stdin = Object.assign(new EventEmitter(), { unref: vi.fn(), destroy: vi.fn() })
  proc.kill = vi.fn((signal?: NodeJS.Signals) => {
    if (exitOnKill || signal === 'SIGKILL') {
      proc.signalCode = signal ?? 'SIGTERM'
      proc.killed = true
    }
    return true
  })
  proc.unref = vi.fn()
  return proc
}

beforeEach(() => {
  h.spawn.mockReset()
  h.writeFile.mockReset().mockResolvedValue(undefined)
  h.warn.mockReset()
})

describe('DirectCoreLauncher (launchDirectCore)', () => {
  it('spawns mihomo with controller CLI args and forwards stdout, stderr, and exit events', async () => {
    const coreProc = makeChild(41001)
    const watchdogProc = makeChild(41002)
    h.spawn.mockImplementation((cmd: string) => (cmd === 'sh' ? watchdogProc : coreProc))

    const { launchDirectCore } = await import('./launcher')
    const lease = launchDirectCore({
      corePath: '/opt/clash-party/resources/sidecar/mihomo',
      workDir: '/test/work',
      safePath: '/test/safe',
      controller: { type: 'unix', socketPath: '/tmp/test.sock' },
      cpuPriority: 'PRIORITY_NORMAL',
      ageSecretKey: 'AGE-SECRET-KEY-TEST',
      detached: false
    })

    expect(lease.owner).toBe('direct')
    expect(lease.pid).toBe(41001)
    expect(lease.isRunning()).toBe(true)
    expect(h.spawn).toHaveBeenCalledWith(
      '/opt/clash-party/resources/sidecar/mihomo',
      ['-d', '/test/work', '-ext-ctl-unix', '/tmp/test.sock'],
      expect.objectContaining({
        detached: false,
        env: expect.objectContaining({
          CLASH_AGE_SECRET_KEY: 'AGE-SECRET-KEY-TEST'
        })
      })
    )

    const chunks: string[] = []
    const exits: Array<[number | null, NodeJS.Signals | null]> = []
    lease.subscribe({
      onOutputChunk: (stream, chunk) => chunks.push(`${stream}:${chunk.toString()}`),
      onExit: (code, signal) => exits.push([code, signal])
    })

    coreProc.stdout.emit('data', Buffer.from('hello\n'))
    coreProc.stderr.emit('data', Buffer.from('err\n'))
    coreProc.exitCode = 0
    coreProc.emit('close', 0, null)

    expect(chunks).toEqual(['stdout:hello\n', 'stderr:err\n'])
    expect(exits).toEqual([[0, null]])
    expect(lease.isRunning()).toBe(false)
  })

  it('escalates SIGINT to SIGKILL on stop timeout and writes core.pid on detach', async () => {
    const stubbornProc = makeChild(42001, false)
    const watchdogProc = makeChild(42002)
    h.spawn.mockImplementation((cmd: string) => (cmd === 'sh' ? watchdogProc : stubbornProc))

    const { launchDirectCore } = await import('./launcher')
    const lease = launchDirectCore({
      corePath: '/opt/clash-party/resources/sidecar/mihomo',
      workDir: '/test/work',
      controller: { type: 'unix', socketPath: '/tmp/test.sock' },
      cpuPriority: 'PRIORITY_NORMAL',
      detached: false
    })

    await lease.stop({ timeoutMs: 60 })
    expect(stubbornProc.kill).toHaveBeenNthCalledWith(1, 'SIGINT')
    expect(stubbornProc.kill).toHaveBeenNthCalledWith(2, 'SIGKILL')

    const detachedProc = makeChild(43001)
    h.spawn.mockReturnValue(detachedProc)
    const detachedLease = launchDirectCore({
      corePath: '/opt/clash-party/resources/sidecar/mihomo',
      workDir: '/test/work',
      controller: { type: 'unix', socketPath: '/tmp/test-detached.sock' },
      cpuPriority: 'PRIORITY_NORMAL',
      detached: true
    })

    await expect(detachedLease.detach()).resolves.toBe(true)
    expect(h.writeFile).toHaveBeenCalledWith(path.join('/test/data', 'core.pid'), '43001')
  })
})
