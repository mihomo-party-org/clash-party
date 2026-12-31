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
