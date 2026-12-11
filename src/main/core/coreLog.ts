export const DEFAULT_CORE_LOG_LINE_LIMIT = 16 * 1024

const LOG_LEVEL_SEVERITY: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warning: 2,
  error: 3,
  silent: 4
}

export interface LineBuffer {
  push: (chunk: Buffer | string) => void
  pushLine: (line: string) => void
  flush: () => void
  reset: () => void
}

function stripTrailingCarriageReturn(value: string): string {
  return value.endsWith('\r') ? value.slice(0, -1) : value
}

function capLineTail(value: string, maxLineLength: number): string {
  if (maxLineLength > 0 && value.length > maxLineLength) {
    return value.slice(-maxLineLength)
  }
  return value
}

export function createLineBuffer(
  onLine: (line: string) => void,
  maxLineLength = DEFAULT_CORE_LOG_LINE_LIMIT
): LineBuffer {
  let partial = ''

  const emitNormalizedLine = (rawLine: string): void => {
    const clean = capLineTail(stripTrailingCarriageReturn(rawLine), maxLineLength)
    onLine(clean)
  }

  return {
    push(chunk: Buffer | string): void {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (!text) return

      const combined = partial + text
      const parts = combined.split('\n')
      partial = capLineTail(parts.pop() ?? '', maxLineLength)

      for (const part of parts) {
        emitNormalizedLine(part)
      }
    },

    pushLine(line: string): void {
      const normalized = line.replace(/\r?\n$/, '')
      emitNormalizedLine(normalized)
    },

    flush(): void {
      if (!partial) return
      const remaining = partial
      partial = ''
      emitNormalizedLine(remaining)
    },

    reset(): void {
      partial = ''
    }
  }
}

export type CoreOutputSource = 'stdout' | 'stderr'

export interface CoreOutputSessionOptions {
  onLine: (line: string, source: CoreOutputSource) => void
  writeRaw?: (chunk: Buffer | string, source: CoreOutputSource) => void
  maxLineLength?: number
}

export interface CoreOutputSession {
  pushChunk: (source: CoreOutputSource, chunk: Buffer | string) => void
  pushLine: (source: CoreOutputSource, line: string) => void
  close: () => void
  readonly closed: boolean
}

export function createCoreOutputSession(options: CoreOutputSessionOptions): CoreOutputSession {
  const { onLine, writeRaw, maxLineLength = DEFAULT_CORE_LOG_LINE_LIMIT } = options
  let closed = false

  const stdoutBuffer = createLineBuffer((line) => onLine(line, 'stdout'), maxLineLength)
  const stderrBuffer = createLineBuffer((line) => onLine(line, 'stderr'), maxLineLength)

  const bufferFor = (source: CoreOutputSource): LineBuffer =>
    source === 'stdout' ? stdoutBuffer : stderrBuffer

  return {
    pushChunk(source: CoreOutputSource, chunk: Buffer | string): void {
      if (closed) return
      writeRaw?.(chunk, source)
      bufferFor(source).push(chunk)
    },

    pushLine(source: CoreOutputSource, line: string): void {
      if (closed) return
      const clean = line.replace(/\r?\n$/, '')
      writeRaw?.(`${clean}\n`, source)
      bufferFor(source).pushLine(clean)
    },

    close(): void {
      if (closed) return
      closed = true
      stdoutBuffer.flush()
      stderrBuffer.flush()
    },

    get closed(): boolean {
      return closed
    }
  }
}

export function normalizeCoreLogLevel(level?: LogLevel | string): LogLevel {
  if (level === 'warn') return 'warning'
  if (
    level === 'debug' ||
    level === 'info' ||
    level === 'warning' ||
    level === 'error' ||
    level === 'silent'
  ) {
    return level
  }
  return 'info'
}

export function resolveCoreLogSubscriptionLevel(configuredLevel?: LogLevel): 'debug' | 'info' {
  return normalizeCoreLogLevel(configuredLevel) === 'debug' ? 'debug' : 'info'
}

export function shouldForwardCoreLog(
  eventLevel: LogLevel | string,
  configuredLevel?: LogLevel
): boolean {
  const target = normalizeCoreLogLevel(configuredLevel)
  if (target === 'silent') return false

  const normalizedEvent =
    eventLevel === 'warn'
      ? 'warning'
      : eventLevel === 'debug' ||
          eventLevel === 'info' ||
          eventLevel === 'warning' ||
          eventLevel === 'error'
        ? eventLevel
        : undefined

  if (!normalizedEvent) return false
  return LOG_LEVEL_SEVERITY[normalizedEvent] >= LOG_LEVEL_SEVERITY[target]
}

export type CoreApiLogListener = (log: IMihomoLogInfo) => void

const coreApiLogListeners = new Set<CoreApiLogListener>()
let processCoreLogAttached = false

export function subscribeCoreApiLogs(listener: CoreApiLogListener): () => void {
  coreApiLogListeners.add(listener)
  return () => {
    coreApiLogListeners.delete(listener)
  }
}

export function emitCoreApiLog(log: IMihomoLogInfo): void {
  for (const listener of coreApiLogListeners) {
    try {
      listener(log)
    } catch {
      // Isolate individual observer errors so other listeners continue receiving logs.
    }
  }
}

export function setProcessCoreLogAttached(attached: boolean): void {
  processCoreLogAttached = attached
}

export function isProcessCoreLogAttached(): boolean {
  return processCoreLogAttached
}
