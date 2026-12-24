import { describe, expect, it } from 'vitest'
import { fillPacPorts, localProxyPorts } from './localProxyPorts'

const defaultPac = 'return "PROXY 127.0.0.1:%mixed-port%; SOCKS5 127.0.0.1:%mixed-port%; DIRECT;";'

describe('local proxy ports (#1572)', () => {
  it('uses DIRECT for disabled local proxies while preserving custom proxies', () => {
    const ports = localProxyPorts({ 'mixed-port': 0, 'socks-port': 0, port: 0 })
    expect(fillPacPorts(defaultPac, ports)).toBe('return "DIRECT; DIRECT; DIRECT;";')
    for (const protocol of ['PROXY', 'HTTP', 'HTTPS', 'SOCKS', 'SOCKS5']) {
      expect(fillPacPorts(`return "${protocol} 127.0.0.1:%mixed-port%";`, ports)).toBe(
        'return "DIRECT";'
      )
    }
    expect(
      fillPacPorts('return "PROXY custom.example:8080; PROXY localhost:%mixed-port%";', ports)
    ).toBe('return "PROXY custom.example:8080; DIRECT";')
  })

  it('uses the mixed port for both while it is on', () => {
    expect(localProxyPorts({ 'mixed-port': 7890, 'socks-port': 7891, port: 7892 })).toEqual({
      http: 7890,
      socks: 7890
    })
    expect(localProxyPorts({})).toEqual({ http: 7890, socks: 7890 })
  })

  it('uses the HTTP and SOCKS ports when the mixed port is off', () => {
    expect(localProxyPorts({ 'mixed-port': 0, 'socks-port': 7891, port: 7892 })).toEqual({
      http: 7892,
      socks: 7891
    })
    expect(localProxyPorts({ 'mixed-port': 0, 'socks-port': 0, port: 7892 })).toEqual({
      http: 7892,
      socks: undefined
    })
    expect(localProxyPorts({ 'mixed-port': 0, 'socks-port': 0, port: 0 })).toEqual({
      http: undefined,
      socks: undefined
    })
  })

  it('fills the PAC script the same way as before while the mixed port is on', () => {
    expect(fillPacPorts(defaultPac, { http: 7890, socks: 7890 })).toBe(
      'return "PROXY 127.0.0.1:7890; SOCKS5 127.0.0.1:7890; DIRECT;";'
    )
  })

  it('points PAC PROXY entries at the HTTP port and SOCKS entries at the SOCKS port', () => {
    expect(fillPacPorts(defaultPac, { http: 7892, socks: 7891 })).toBe(
      'return "PROXY 127.0.0.1:7892; SOCKS5 127.0.0.1:7891; DIRECT;";'
    )
    expect(
      fillPacPorts('return "SOCKS 127.0.0.1:%mixed-port%";', { http: 7892, socks: 7891 })
    ).toBe('return "SOCKS 127.0.0.1:7891";')
    expect(fillPacPorts(defaultPac, { http: 7892 })).toBe('return "PROXY 127.0.0.1:7892; DIRECT;";')
    expect(fillPacPorts(defaultPac, { socks: 7891 })).toBe(
      'return "SOCKS5 127.0.0.1:7891; DIRECT;";'
    )
    expect(fillPacPorts('return "SOCKS 127.0.0.1:%mixed-port%";', { http: 7892 })).toBe(
      'return "DIRECT";'
    )
    expect(fillPacPorts('return "PROXY 127.0.0.1:%mixed-port%";', { socks: 7891 })).toBe(
      'return "DIRECT";'
    )
  })
})
