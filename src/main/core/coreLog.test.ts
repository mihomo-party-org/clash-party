import { afterEach, describe, expect, it } from 'vitest'
import {
  createCoreOutputSession,
  createLineBuffer,
  emitCoreApiLog,
  isProcessCoreLogAttached,
  normalizeCoreLogLevel,
  resolveCoreLogSubscriptionLevel,
  setProcessCoreLogAttached,
  shouldForwardCoreLog,
  subscribeCoreApiLogs
} from './coreLog'

afterEach(() => {
  setProcessCoreLogAttached(false)
})

describe('createLineBuffer', () => {
  it('reassembles lines split across chunks and handles multi-line chunks', () => {
    const lines: string[] = []
    const buffer = createLineBuffer((line) => lines.push(line))

    buffer.push(Buffer.from('first part '))
    expect(lines).toEqual([])

    buffer.push(Buffer.from('completed\nsecond line\nthird '))
    expect(lines).toEqual(['first part completed', 'second line'])

    buffer.flush()
    expect(lines).toEqual(['first part completed', 'second line', 'third '])
  })

  it('normalizes CRLF endings even when CR and LF split across chunk boundaries', () => {
    const lines: string[] = []
    const buffer = createLineBuffer((line) => lines.push(line))

    buffer.push('alpha\r')
    buffer.push('\nbeta\r\ngamma\r')
    buffer.flush()

    expect(lines).toEqual(['alpha', 'beta', 'gamma'])
  })

  it('caps oversized partial lines to the configured byte/char limit and supports reset', () => {
    const lines: string[] = []
    const buffer = createLineBuffer((line) => lines.push(line), 8)

    buffer.push('0123456789abcdef')
    buffer.push('\n')
    expect(lines).toEqual(['89abcdef'])

    buffer.push('discard-me')
    buffer.reset()
    buffer.flush()
    expect(lines).toEqual(['89abcdef'])
  })
})

describe('createCoreOutputSession', () => {
  it('keeps stdout and stderr partial buffers isolated while supporting both pushChunk and pushLine', () => {
    const seen: Array<{ source: string; line: string }> = []
    const rawWrites: Array<{ source: string; text: string }> = []

    const session = createCoreOutputSession({
      onLine: (line, source) => seen.push({ source, line }),
      writeRaw: (chunk, source) =>
        rawWrites.push({
          source,
          text: typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        })
    })

    session.pushChunk('stdout', 'out-1 ')
    session.pushChunk('stderr', 'err-line\nerr-tail')
    session.pushChunk('stdout', 'done\n')
    session.pushLine('stdout', 'helper-event-line')
    session.close()
    // Subsequent calls after close are ignored.
    session.pushLine('stdout', 'ignored-after-close')

    expect(seen).toEqual([
      { source: 'stderr', line: 'err-line' },
      { source: 'stdout', line: 'out-1 done' },
      { source: 'stdout', line: 'helper-event-line' },
      { source: 'stderr', line: 'err-tail' }
    ])
    expect(rawWrites).toContainEqual({ source: 'stdout', text: 'helper-event-line\n' })
    expect(session.closed).toBe(true)
  })
})

describe('core log level utilities', () => {
  it('maps user log levels to info+ subscription unless debug is explicitly selected', () => {
    expect(resolveCoreLogSubscriptionLevel(undefined)).toBe('info')
    expect(resolveCoreLogSubscriptionLevel('silent')).toBe('info')
    expect(resolveCoreLogSubscriptionLevel('error')).toBe('info')
    expect(resolveCoreLogSubscriptionLevel('warning')).toBe('info')
    expect(resolveCoreLogSubscriptionLevel('info')).toBe('info')
    expect(resolveCoreLogSubscriptionLevel('debug')).toBe('debug')
    expect(normalizeCoreLogLevel('warn')).toBe('warning')
  })

  it('filters renderer-forwarded logs according to configured threshold', () => {
    const eventLevels: Array<LogLevel | string> = ['debug', 'info', 'warning', 'warn', 'error']

    expect(eventLevels.map((lvl) => shouldForwardCoreLog(lvl, 'silent'))).toEqual([
      false,
      false,
      false,
      false,
      false
    ])
    expect(eventLevels.map((lvl) => shouldForwardCoreLog(lvl, 'error'))).toEqual([
      false,
      false,
      false,
      false,
      true
    ])
    expect(eventLevels.map((lvl) => shouldForwardCoreLog(lvl, 'warning'))).toEqual([
      false,
      false,
      true,
      true,
      true
    ])
    expect(eventLevels.map((lvl) => shouldForwardCoreLog(lvl, 'info'))).toEqual([
      false,
      true,
      true,
      true,
      true
    ])
    expect(eventLevels.map((lvl) => shouldForwardCoreLog(lvl, 'debug'))).toEqual([
      true,
      true,
      true,
      true,
      true
    ])
    expect(shouldForwardCoreLog('silent', 'debug')).toBe(false)
  })
})

describe('core API log observer bus and attachment flag', () => {
  it('delivers log events to subscribers, isolates listener errors, and unsubscribes cleanly', () => {
    const received: IMihomoLogInfo[] = []
    const unsubscribeFaulty = subscribeCoreApiLogs(() => {
      throw new Error('boom')
    })
    const unsubscribeGood = subscribeCoreApiLogs((log) => received.push(log))

    const sample: IMihomoLogInfo = { type: 'info', payload: '[Tailscale](ts) hello' }
    emitCoreApiLog(sample)
    expect(received).toEqual([sample])

    unsubscribeFaulty()
    unsubscribeGood()
    emitCoreApiLog(sample)
    expect(received).toHaveLength(1)

    expect(isProcessCoreLogAttached()).toBe(false)
    setProcessCoreLogAttached(true)
    expect(isProcessCoreLogAttached()).toBe(true)
  })
})
