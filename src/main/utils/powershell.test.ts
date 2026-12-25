import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getWindowsPowerShellMajorVersion } from './powershell'

const mocks = vi.hoisted(() => ({ execFile: vi.fn() }))
vi.mock('child_process', () => ({ execFile: mocks.execFile }))

type Callback = (error: Error | null, result?: { stdout: string }) => void

// `installed` is the version in the registry, `command` the output of powershell on PATH.
function mockPowerShell(installed: string | null, command: string | null): void {
  mocks.execFile.mockImplementation(
    (file: string, _args: string[], _options: unknown, callback: Callback) => {
      const stdout =
        file === 'reg'
          ? installed && `    PowerShellVersion    REG_SZ    ${installed}\r\n`
          : command
      if (stdout === null) callback(Object.assign(new Error('failed'), { code: 1 }))
      else callback(null, { stdout })
    }
  )
}

describe('Windows PowerShell version', () => {
  beforeEach(() => {
    mocks.execFile.mockReset()
  })

  it('accepts a portable PowerShell on PATH that is not in the registry (#1815)', async () => {
    mockPowerShell(null, '5\r\n')
    expect(await getWindowsPowerShellMajorVersion()).toBe(5)
  })

  it('still reports an outdated PowerShell', async () => {
    mockPowerShell(null, '2\r\n')
    expect(await getWindowsPowerShellMajorVersion()).toBe(2)
  })

  it('keeps the registry version when powershell cannot be run', async () => {
    mockPowerShell('4.0', null)
    expect(await getWindowsPowerShellMajorVersion()).toBe(4)
  })

  it('does not start powershell when the installed version is new enough', async () => {
    mockPowerShell('5.1.22621.1', '2\r\n')
    expect(await getWindowsPowerShellMajorVersion()).toBe(5)
    expect(mocks.execFile).toHaveBeenCalledOnce()
  })
})
