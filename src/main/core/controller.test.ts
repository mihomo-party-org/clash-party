import { describe, expect, it } from 'vitest'
import {
  controllerCliArgs,
  controllerEndpointKey,
  formatControllerEndpoint,
  type ControllerEndpoint
} from './controller'

describe('ControllerEndpoint utilities', () => {
  it('formats keys, CLI args, and safe log labels across unix, pipe, and tcp endpoints', () => {
    const unixEndpoint: ControllerEndpoint = {
      type: 'unix',
      socketPath: '/run/clash-party/core-1000/mihomo-s1.sock'
    }
    const pipeEndpoint: ControllerEndpoint = {
      type: 'pipe',
      pipePath: '\\\\.\\pipe\\MihomoParty\\mihomo-user-1234'
    }
    const tcpA: ControllerEndpoint = {
      type: 'tcp',
      host: '127.0.0.1',
      port: 9090,
      secret: 'top-secret-a'
    }
    const tcpB: ControllerEndpoint = {
      type: 'tcp',
      host: '127.0.0.1',
      port: 9090,
      secret: 'top-secret-b'
    }

    expect(controllerEndpointKey(unixEndpoint)).toBe(
      'unix:/run/clash-party/core-1000/mihomo-s1.sock'
    )
    expect(formatControllerEndpoint(unixEndpoint)).toBe('/run/clash-party/core-1000/mihomo-s1.sock')
    expect(controllerCliArgs(unixEndpoint)).toEqual([
      '-ext-ctl-unix',
      '/run/clash-party/core-1000/mihomo-s1.sock'
    ])

    expect(controllerEndpointKey(pipeEndpoint)).toBe(
      'pipe:\\\\.\\pipe\\MihomoParty\\mihomo-user-1234'
    )
    expect(formatControllerEndpoint(pipeEndpoint)).toBe(
      '\\\\.\\pipe\\MihomoParty\\mihomo-user-1234'
    )
    expect(controllerCliArgs(pipeEndpoint)).toEqual([
      '-ext-ctl-pipe',
      '\\\\.\\pipe\\MihomoParty\\mihomo-user-1234'
    ])

    // Secret changes must invalidate endpoint cache keys, while formatted log strings must never leak secrets
    expect(controllerEndpointKey(tcpA)).not.toBe(controllerEndpointKey(tcpB))
    expect(formatControllerEndpoint(tcpA)).toBe('http://127.0.0.1:9090')
    expect(formatControllerEndpoint(tcpA)).not.toContain('top-secret-a')
    expect(controllerCliArgs(tcpA)).toEqual(['-ext-ctl', '127.0.0.1:9090'])
  })
})
