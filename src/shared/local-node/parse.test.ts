import { describe, expect, it } from 'vitest'
import { parseLocalNodeInput } from './parse'

function parseOne(line: string): Record<string, unknown> {
  const result = parseLocalNodeInput(line)
  expect(result.errors).toEqual([])
  expect(result.nodes).toHaveLength(1)
  return result.nodes[0]
}

describe('socks share links', () => {
  it.each(['socks', 'socks5', 'socks5h'])(
    'imports %s credentials containing a slash in standard base64',
    (scheme) => {
      const userinfo = Buffer.from('u:??').toString('base64')
      expect(userinfo).toContain('/')
      expect(parseOne(`${scheme}://${userinfo}@example.com:1080/?udp=1#home`)).toMatchObject({
        type: 'socks5',
        server: 'example.com',
        port: 1080,
        name: 'home',
        username: 'u',
        password: '??'
      })
    }
  )

  it('decodes base64 userinfo as exported by v2rayN', () => {
    const userinfo = Buffer.from('alice:s3cret').toString('base64')
    expect(parseOne(`socks://${userinfo}@203.0.113.10:1080#home`)).toEqual({
      type: 'socks5',
      server: '203.0.113.10',
      port: 1080,
      name: 'home',
      username: 'alice',
      password: 's3cret'
    })
  })

  it('accepts padded, percent-encoded and URL-safe base64 userinfo', () => {
    const padded = Buffer.from('bob:pw1').toString('base64')
    expect(padded.endsWith('=')).toBe(true)
    const urlSafe = Buffer.from('u?:p>~').toString('base64url')
    expect(urlSafe).toMatch(/[-_]/)

    expect(parseOne(`socks5://${padded}@example.com:1080`)).toMatchObject({
      username: 'bob',
      password: 'pw1'
    })
    expect(parseOne(`socks5://${encodeURIComponent(padded)}@example.com:1080`)).toMatchObject({
      username: 'bob',
      password: 'pw1'
    })
    expect(parseOne(`socks://${urlSafe}@example.com:1080`)).toMatchObject({
      username: 'u?',
      password: 'p>~'
    })
  })

  it('keeps colons in a base64-encoded password', () => {
    const userinfo = Buffer.from('carol:a:b:c').toString('base64')
    expect(parseOne(`socks5h://${userinfo}@example.com:1080`)).toMatchObject({
      username: 'carol',
      password: 'a:b:c'
    })
  })

  it('keeps plain userinfo as is', () => {
    expect(parseOne('socks5://alice:s3cret@example.com:1080')).toMatchObject({
      username: 'alice',
      password: 's3cret'
    })
    expect(parseOne('socks5://user%40corp:p%3Aw@example.com:1080')).toMatchObject({
      username: 'user@corp',
      password: 'p:w'
    })

    const usernameOnly = parseOne('socks5://alice@example.com:1080')
    expect(usernameOnly.username).toBe('alice')
    expect(usernameOnly).not.toHaveProperty('password')

    const noAuth = parseOne('socks5://example.com:1080')
    expect(noAuth).not.toHaveProperty('username')
    expect(noAuth).not.toHaveProperty('password')
  })
})

describe('shadowsocks SIP003 plugin options', () => {
  const credentials = Buffer.from('aes-256-gcm:s3cret').toString('base64')

  it('parses bare boolean flags such as tls and explicit false flags such as mux=0', () => {
    const plugin = encodeURIComponent(
      'v2ray-plugin;mode=websocket;tls;mux=0;host=example.com;path=/ws'
    )
    expect(parseOne(`ss://${credentials}@example.com:443/?plugin=${plugin}#ws-tls`)).toEqual({
      type: 'ss',
      server: 'example.com',
      port: 443,
      cipher: 'aes-256-gcm',
      password: 's3cret',
      name: 'ws-tls',
      plugin: 'v2ray-plugin',
      'plugin-opts': {
        mode: 'websocket',
        tls: true,
        mux: false,
        host: 'example.com',
        path: '/ws'
      }
    })
  })

  it('parses bare kcptun flags and boolean plugin options from ss schema', () => {
    const kcpPlugin = encodeURIComponent('kcptun;nocomp;acknodelay;crypt=aes;key=secret;mtu=1350')
    expect(parseOne(`ss://${credentials}@example.com:4000/?plugin=${kcpPlugin}#kcp`)).toMatchObject(
      {
        plugin: 'kcptun',
        'plugin-opts': {
          nocomp: true,
          acknodelay: true,
          crypt: 'aes',
          key: 'secret',
          mtu: 1350
        }
      }
    )

    const v2Plugin = encodeURIComponent(
      'v2ray-plugin;TLS;skip-cert-verify=1;v2ray-http-upgrade;v2ray-http-upgrade-fast-open=false;host=example.com'
    )
    expect(parseOne(`ss://${credentials}@example.com:443/?plugin=${v2Plugin}`)).toMatchObject({
      plugin: 'v2ray-plugin',
      'plugin-opts': {
        tls: true,
        'skip-cert-verify': true,
        'v2ray-http-upgrade': true,
        'v2ray-http-upgrade-fast-open': false,
        host: 'example.com'
      }
    })
  })

  it('does not mistake a bare flag for the plugin name when the name is omitted', () => {
    const afterOption = encodeURIComponent('mode=websocket;tls;host=example.com')
    expect(parseOne(`ss://${credentials}@example.com:443/?plugin=${afterOption}`)).toMatchObject({
      plugin: 'v2ray-plugin',
      'plugin-opts': {
        mode: 'websocket',
        tls: true,
        host: 'example.com'
      }
    })

    const leadingFlag = encodeURIComponent('tls;host=example.com')
    expect(parseOne(`ss://${credentials}@example.com:443/?plugin=${leadingFlag}`)).toMatchObject({
      plugin: 'v2ray-plugin',
      'plugin-opts': {
        tls: true,
        host: 'example.com'
      }
    })
  })

  it('keeps plugin name aliases and key=value options working', () => {
    const obfs = encodeURIComponent('obfs-local;obfs=tls;obfs-host=example.com')
    expect(parseOne(`ss://${credentials}@example.com:8388/?plugin=${obfs}`)).toMatchObject({
      plugin: 'obfs',
      'plugin-opts': {
        mode: 'tls',
        host: 'example.com'
      }
    })

    const nameOnly = parseOne(`ss://${credentials}@example.com:8388/?plugin=v2ray-plugin`)
    expect(nameOnly.plugin).toBe('v2ray-plugin')
    expect(nameOnly).not.toHaveProperty('plugin-opts')
  })
})
