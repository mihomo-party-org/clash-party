import { describe, expect, it } from 'vitest'
import { parseTailscaleLog } from './tailscale-auth'

describe('parseTailscaleLog', () => {
  it('parses interactive Tailscale HTTPS login URLs from raw payload and logrus stdout lines', () => {
    expect(
      parseTailscaleLog(
        '[Tailscale](Tailscale) To start this tsnet server, restart with TS_AUTHKEY set, or go to: https://login.tailscale.com/a/1234567890ab'
      )
    ).toEqual({
      type: 'auth',
      request: {
        name: 'Tailscale',
        url: 'https://login.tailscale.com/a/1234567890ab'
      }
    })

    expect(
      parseTailscaleLog(
        'time="2026-12-11T04:18:00+08:00" level=info msg="[Tailscale](ts (prod)) To start this tsnet server, restart with TS_AUTHKEY set, or go to: http://headscale.example.com:8080/register/nodekey:abcdef"'
      )
    ).toEqual({
      type: 'auth',
      request: {
        name: 'ts (prod)',
        url: 'http://headscale.example.com:8080/register/nodekey:abcdef'
      }
    })
  })

  it('strips trailing angle brackets, quotes, and whitespace from login URLs', () => {
    expect(
      parseTailscaleLog(
        '[Tailscale](node1) To start this tsnet server, restart with TS_AUTHKEY set, or go to: https://login.tailscale.com/a/abc123> (expires soon)'
      )
    ).toEqual({
      type: 'auth',
      request: {
        name: 'node1',
        url: 'https://login.tailscale.com/a/abc123'
      }
    })
  })

  it('matches all post-login AuthLoop completion states including Running and NeedsMachineAuth', () => {
    for (const state of ['Starting', 'Running', 'NeedsMachineAuth', 'Stopped', 'InUseOtherUser']) {
      expect(parseTailscaleLog(`[Tailscale](Tailscale) AuthLoop: state is ${state}; done`)).toEqual(
        {
          type: 'done',
          name: 'Tailscale'
        }
      )

      expect(
        parseTailscaleLog(
          `time="2026-12-11T04:20:00Z" level=info msg="[Tailscale](ts (work)) AuthLoop: state is ${state}; done"`
        )
      ).toEqual({
        type: 'done',
        name: 'ts (work)'
      })
    }
  })

  it('rejects non-completed states, missing node names, and malformed log lines', () => {
    expect(
      parseTailscaleLog('[Tailscale](Tailscale) AuthLoop: state is NeedsLogin; done')
    ).toBeUndefined()
    expect(
      parseTailscaleLog('[Tailscale](Tailscale) AuthLoop: state is NoState; done')
    ).toBeUndefined()
    expect(parseTailscaleLog('[Tailscale]() AuthLoop: state is Running; done')).toBeUndefined()
    expect(parseTailscaleLog('[Tailscale](Tailscale) AuthLoop: state is ; done')).toBeUndefined()
    expect(parseTailscaleLog('[Tailscale](Tailscale) AuthLoop: state is Running')).toBeUndefined()
    expect(
      parseTailscaleLog(
        '[Tailscale](Tailscale) To start this tsnet server, restart with TS_AUTHKEY set, or go to: ftp://invalid.example.com'
      )
    ).toBeUndefined()
    expect(parseTailscaleLog('ordinary core log line')).toBeUndefined()
  })
})
