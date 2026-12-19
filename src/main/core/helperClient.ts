import { realpathSync } from 'fs'
import http from 'http'
import { setTimeout as delay } from 'timers/promises'
import type { ControllerEndpoint } from './controller'
import { createLineBuffer, DEFAULT_CORE_LOG_LINE_LIMIT } from './coreLog'

export const LINUX_HELPER_SOCKET_PATH = '/run/clash-party/helper.sock'
export const HELPER_PROTOCOL_VERSION = 1

export type HelperCoreName = 'mihomo' | 'mihomo-alpha' | 'mihomo-smart' | 'mihomo-specific'

export interface HelperPingResponse {
  protocolVersion: number
  helperVersion: string
  executablePath: string
  executableDeleted: boolean
  unitUpToDate?: boolean
  platform: string
  ownerUid: number
  ownerGid: number
  capabilities: string[]
}

export interface HelperSessionInfo {
  sessionId: string
  coreName: HelperCoreName
  pid: number
  startedAt: string
  controller: ControllerEndpoint
}

export interface HelperStatusResponse {
  state: 'idle' | 'running_attached' | 'running_detached'
  session?: HelperSessionInfo
}

export interface HelperStartRequest {
  sessionId: string
  coreName: HelperCoreName
  workDir: string
  safePath?: string
  ageSecretKey?: string
  clientPid?: number
}

export interface HelperStartResponse {
  sessionId: string
  pid: number
  controller: ControllerEndpoint
}

export interface HelperStopResponse {
  sessionId?: string
  stopped: boolean
  reason?: string
}

export interface HelperAttachResponse {
  sessionId: string
  pid: number
  controller: ControllerEndpoint
  state: 'running_attached'
  lastSeq?: number
}

export interface HelperCoreEvent {
  seq: number
  ts: number
  type: 'stdout' | 'stderr' | 'exit'
  line?: string
  code?: number | null
  signal?: string | null
}

export class HelperApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'HelperApiError'
    this.status = status
    this.code = code
  }
}

export interface HelperClient {
  readonly socketPath: string
  ping(timeoutMs?: number): Promise<HelperPingResponse>
  isReady(expectedExecutablePath?: string): Promise<boolean>
  status(): Promise<HelperStatusResponse>
  start(params: HelperStartRequest): Promise<HelperStartResponse>
  stop(sessionId: string, force?: boolean, timeoutMs?: number): Promise<HelperStopResponse>
  detach(sessionId: string): Promise<void>
  attach(sessionId: string, clientPid?: number): Promise<HelperAttachResponse>
  streamEvents(
    sessionId: string,
    options: {
      after?: number
      onEvent: (event: HelperCoreEvent) => void
      onError?: (error: Error) => void
    }
  ): () => void
}

function resolveRealPath(targetPath: string): string {
  try {
    return realpathSync(targetPath)
  } catch {
    return targetPath
  }
}

export function createHelperClient(socketPath = LINUX_HELPER_SOCKET_PATH): HelperClient {
  const requestOnce = <T>(
    method: 'GET' | 'POST',
    requestPath: string,
    body?: unknown,
    timeoutMs = 8000
  ): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf-8')
      const headers: http.OutgoingHttpHeaders = {
        Host: 'localhost'
      }
      if (payload) {
        headers['Content-Type'] = 'application/json'
        headers['Content-Length'] = payload.byteLength
      }

      const req = http.request(
        {
          socketPath,
          path: requestPath,
          method,
          headers,
          agent: false
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('error', reject)
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf-8')
            const status = res.statusCode ?? 500
            let parsed: unknown
            try {
              parsed = raw ? JSON.parse(raw) : {}
            } catch {
              reject(
                new HelperApiError(
                  status,
                  'invalid_response',
                  `Invalid JSON from helper (${status})`
                )
              )
              return
            }

            if (status >= 400) {
              const errObj = (parsed ?? {}) as { error?: string; message?: string }
              reject(
                new HelperApiError(
                  status,
                  errObj.error || 'helper_error',
                  errObj.message || `Helper request failed with status ${status}`
                )
              )
              return
            }

            resolve(parsed as T)
          })
        }
      )

      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`Helper request ${method} ${requestPath} timed out (${timeoutMs}ms)`))
      })
      req.on('error', reject)

      if (payload) {
        req.write(payload)
      }
      req.end()
    })

  const requestJson = async <T>(
    method: 'GET' | 'POST',
    requestPath: string,
    body?: unknown,
    timeoutMs = 8000
  ): Promise<T> => {
    try {
      return await requestOnce<T>(method, requestPath, body, timeoutMs)
    } catch (error) {
      // If the helper's idle timer fired right as this request arrived, systemd's socket
      // remains open and activates a fresh helper instance on the retry.
      if (error instanceof HelperApiError && error.code === 'shutting_down') {
        await delay(80)
        return requestOnce<T>(method, requestPath, body, timeoutMs)
      }
      throw error
    }
  }

  return {
    socketPath,
    ping(timeoutMs = 3000) {
      return requestJson<HelperPingResponse>('GET', '/ping', undefined, timeoutMs)
    },
    async isReady(expectedExecutablePath?: string) {
      try {
        const info = await requestJson<HelperPingResponse>('GET', '/ping', undefined, 3000)
        if (
          info.protocolVersion !== HELPER_PROTOCOL_VERSION ||
          info.executableDeleted ||
          !info.unitUpToDate
        ) {
          return false
        }
        if (
          expectedExecutablePath &&
          info.executablePath !== resolveRealPath(expectedExecutablePath)
        ) {
          return false
        }
        return true
      } catch {
        return false
      }
    },
    status() {
      return requestJson<HelperStatusResponse>('GET', '/status', undefined, 3000)
    },
    start(params) {
      return requestJson<HelperStartResponse>('POST', '/start', {
        ...params,
        clientPid: params.clientPid ?? process.pid
      })
    },
    stop(sessionId, force = false, timeoutMs = 6000) {
      return requestJson<HelperStopResponse>('POST', '/stop', { sessionId, force }, timeoutMs)
    },
    async detach(sessionId) {
      await requestJson('POST', '/detach', { sessionId }, 3000)
    },
    attach(sessionId, clientPid = process.pid) {
      return requestJson<HelperAttachResponse>('POST', '/attach', { sessionId, clientPid }, 3000)
    },
    streamEvents(sessionId, { after = 0, onEvent, onError }) {
      let aborted = false
      let sawExit = false
      let cursor = after
      let activeReq: http.ClientRequest | null = null
      let reconnectTimer: NodeJS.Timeout | null = null
      let retries = 2

      const connect = (): void => {
        if (aborted || sawExit) return
        let attemptSettled = false

        const handleDisconnect = (err: Error): void => {
          if (attemptSettled || aborted || sawExit) return
          attemptSettled = true
          if (retries > 0) {
            retries--
            reconnectTimer = setTimeout(connect, 100)
            return
          }
          onError?.(err)
        }

        const lineBuffer = createLineBuffer((line) => {
          if (!line.trim()) return
          try {
            const ev = JSON.parse(line) as HelperCoreEvent
            retries = 2
            if (typeof ev.seq === 'number' && ev.seq > cursor) {
              cursor = ev.seq
            }
            if (ev.type === 'exit') {
              sawExit = true
            }
            onEvent(ev)
          } catch {
            // ignore malformed frame
          }
        }, DEFAULT_CORE_LOG_LINE_LIMIT * 8)

        const req = http.request(
          {
            socketPath,
            path: `/events?sessionId=${encodeURIComponent(sessionId)}&after=${cursor}`,
            method: 'GET',
            headers: { Host: 'localhost' },
            agent: false
          },
          (res) => {
            if ((res.statusCode ?? 500) >= 400) {
              attemptSettled = true
              res.resume()
              if (!aborted) {
                onError?.(
                  new Error(
                    `Helper /events returned HTTP ${res.statusCode ?? 500} for ${sessionId}`
                  )
                )
              }
              return
            }
            res.on('error', (err) => handleDisconnect(err))
            res.on('data', (chunk: Buffer) => {
              if (!aborted) {
                lineBuffer.push(chunk)
              }
            })
            res.on('end', () => {
              if (aborted) return
              lineBuffer.flush()
              if (!sawExit) {
                handleDisconnect(
                  new Error(`Helper /events stream closed before exit for ${sessionId}`)
                )
              } else {
                attemptSettled = true
              }
            })
          }
        )

        activeReq = req
        req.on('error', (err) => handleDisconnect(err))
        req.end()
      }

      connect()

      return () => {
        aborted = true
        if (reconnectTimer) {
          clearTimeout(reconnectTimer)
          reconnectTimer = null
        }
        activeReq?.destroy()
        activeReq = null
      }
    }
  }
}

export const defaultHelperClient = createHelperClient()
