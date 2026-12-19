import { randomUUID } from 'crypto'
import { mkdtemp, rm } from 'fs/promises'
import http from 'http'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../utils/dirs', () => ({ dataDir: () => '/test/data' }))
vi.mock('../utils/age', () => ({ parseAgeSecretKeys: () => [] }))
vi.mock('../utils/logger', () => ({
  managerLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

describe('HelperClient and HelperCoreLauncher over real Unix domain socket', () => {
  let tempDir = ''
  let socketPath = ''
  let server: http.Server | null = null

  beforeEach(async () => {
    if (process.platform === 'win32') {
      socketPath = `\\\\.\\pipe\\cp-helper-test-${randomUUID()}`
    } else {
      tempDir = await mkdtemp(path.join(os.tmpdir(), 'cp-helper-test-'))
      socketPath = path.join(tempDir, 'helper.sock')
    }
  })

  afterEach(async () => {
    if (server) {
      const srv = server
      server = null
      srv.closeAllConnections()
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true })
      tempDir = ''
    }
  })

  it('checks readiness (deleted binary, unit freshness, protocol version) and retries once on 503 shutting_down', async () => {
    let pingCount = 0
    let executableDeleted = false
    let unitUpToDate = true
    const srv = http.createServer((req, res) => {
      if (req.url === '/ping') {
        pingCount++
        if (pingCount === 1) {
          res.writeHead(503, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'shutting_down', message: 'idle exit' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            protocolVersion: 1,
            helperVersion: '2.0.5',
            executablePath: '/opt/clash-party/resources/helper/clash-party-helper',
            executableDeleted,
            unitUpToDate,
            platform: 'linux',
            ownerUid: 1000,
            ownerGid: 1000,
            capabilities: ['CAP_NET_ADMIN']
          })
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    server = srv
    await new Promise<void>((resolve) => srv.listen(socketPath, resolve))

    const { createHelperClient } = await import('./helperClient')
    const client = createHelperClient(socketPath)

    // First call hits 503 shutting_down and transparently retries -> ready
    await expect(
      client.isReady('/opt/clash-party/resources/helper/clash-party-helper')
    ).resolves.toBe(true)
    expect(pingCount).toBe(2)

    // Stale systemd unit on disk -> not ready even when binary and protocol match
    unitUpToDate = false
    await expect(
      client.isReady('/opt/clash-party/resources/helper/clash-party-helper')
    ).resolves.toBe(false)
    unitUpToDate = true

    // Upgraded package where old in-memory binary is marked (deleted) -> not ready
    executableDeleted = true
    await expect(
      client.isReady('/opt/clash-party/resources/helper/clash-party-helper')
    ).resolves.toBe(false)
  })

  it('launches, streams NDJSON events, detaches, re-attaches, and stops via HelperCoreLease', async () => {
    const calls: string[] = []
    let activeSessionId = ''

    const srv = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://localhost')
      calls.push(`${req.method} ${url.pathname}`)

      if (req.method === 'POST' && url.pathname === '/start') {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as {
            sessionId: string
            coreName: string
          }
          activeSessionId = body.sessionId
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              sessionId: activeSessionId,
              pid: 55123,
              controller: {
                type: 'unix',
                socketPath: `/run/clash-party/core-1000/mihomo-${activeSessionId}.sock`
              }
            })
          )
        })
        return
      }

      if (req.method === 'GET' && url.pathname === '/events') {
        calls.pop()
        calls.push(`GET /events?after=${url.searchParams.get('after')}`)
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
        const after = Number(url.searchParams.get('after') || '0')
        if (after < 1) {
          res.write(
            JSON.stringify({
              seq: 1,
              ts: 1,
              type: 'stdout',
              line: 'RESTful API unix listening at: /run/clash-party/core.sock'
            }) + '\n'
          )
        }
        if (after < 2) {
          res.write(
            JSON.stringify({
              seq: 2,
              ts: 2,
              type: 'stderr',
              line: '[Tailscale](ts) AuthLoop: state is Running; done'
            }) + '\n'
          )
        }
        if (after === 2) {
          res.write(JSON.stringify({ seq: 3, ts: 3, type: 'exit', code: 0, signal: null }) + '\n')
          res.end()
        }
        return
      }

      if (req.method === 'POST' && url.pathname === '/detach') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ sessionId: activeSessionId, state: 'running_detached' }))
        return
      }

      if (req.method === 'POST' && url.pathname === '/attach') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            sessionId: activeSessionId,
            pid: 55123,
            controller: {
              type: 'unix',
              socketPath: `/run/clash-party/core-1000/mihomo-${activeSessionId}.sock`
            },
            state: 'running_attached',
            lastSeq: 2
          })
        )
        return
      }

      if (req.method === 'POST' && url.pathname === '/stop') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ sessionId: activeSessionId, stopped: true }))
        return
      }

      res.writeHead(404)
      res.end()
    })
    server = srv
    await new Promise<void>((resolve) => srv.listen(socketPath, resolve))

    const { createHelperClient } = await import('./helperClient')
    const { attachHelperCore, launchHelperCore } = await import('./launcher')
    const client = createHelperClient(socketPath)

    const lease = await launchHelperCore({
      coreName: 'mihomo',
      workDir: '/tmp/work',
      client
    })
    expect(lease.owner).toBe('helper')
    expect(lease.pid).toBe(55123)
    expect(lease.isRunning()).toBe(true)

    const lines: string[] = []
    lease.subscribe({
      onOutputLine: (stream, line) => lines.push(`${stream}:${line}`)
    })
    await vi.waitFor(() => expect(lines).toHaveLength(2))
    expect(lines[0]).toContain('stdout:RESTful API unix listening at')
    expect(lines[1]).toContain('stderr:[Tailscale](ts) AuthLoop')

    // Detach for lightweight mode
    await expect(lease.detach()).resolves.toBe(true)
    expect(lease.isRunning()).toBe(false)

    // Re-attach on next app launch and receive exit event
    const attached = await attachHelperCore(
      {
        sessionId: activeSessionId,
        coreName: 'mihomo',
        pid: 55123,
        startedAt: '2026-12-12T00:00:00Z',
        controller: lease.controller
      },
      client
    )
    const attachedLines: string[] = []
    const exits: Array<[number | null, NodeJS.Signals | null]> = []
    attached.subscribe({
      onOutputLine: (stream, line) => attachedLines.push(`${stream}:${line}`),
      onExit: (code, signal) => exits.push([code, signal])
    })
    await vi.waitFor(() => expect(exits).toEqual([[0, null]]))
    // Attach must skip historical seq 1..2 via lastSeq=2
    expect(attachedLines).toEqual([])
    expect(attached.isRunning()).toBe(false)

    await attached.stop()
    expect(calls).toEqual([
      'POST /start',
      'GET /events?after=0',
      'POST /detach',
      'POST /attach',
      'GET /events?after=2',
      'POST /stop'
    ])
  })

  it('transitions lease to exited on helper crash / premature EOF exhaustion so manager auto-recovers', async () => {
    let eventAttempts = 0
    const srv = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://localhost')
      if (req.method === 'POST' && url.pathname === '/start') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            sessionId: 'a'.repeat(32),
            pid: 66001,
            controller: { type: 'unix', socketPath: '/tmp/c.sock' }
          })
        )
        return
      }
      if (req.method === 'GET' && url.pathname === '/events') {
        eventAttempts++
        if (eventAttempts === 1) {
          // Helper crashes / closes stream without sending exit
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
          res.end()
          return
        }
        // Reconnect hits restarted helper with 404 session_not_found
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'session_not_found', message: 'not found' }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    server = srv
    await new Promise<void>((resolve) => srv.listen(socketPath, resolve))

    const { createHelperClient } = await import('./helperClient')
    const { launchHelperCore } = await import('./launcher')
    const client = createHelperClient(socketPath)

    const lease = await launchHelperCore({
      coreName: 'mihomo',
      workDir: '/tmp/work',
      client
    })
    const errors: string[] = []
    const exits: Array<[number | null, NodeJS.Signals | null]> = []
    lease.subscribe({
      onError: (err) => errors.push(err.message),
      onExit: (code, signal) => exits.push([code, signal])
    })

    await vi.waitFor(() => expect(exits).toEqual([[null, null]]))
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('404')
    expect(lease.isRunning()).toBe(false)
  })
})
