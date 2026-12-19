import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { cleanupWindowsNamedPipes } from './process'

const mocks = vi.hoisted(() => ({
  execFile: vi.fn()
}))

vi.mock('child_process', () => ({
  execFile: mocks.execFile
}))

vi.mock('../utils/dirs', () => ({
  mihomoCoreDir: () => 'C:\\Program Files\\Clash Party\\resources\\sidecar',
  specificCoreDir: () => 'C:\\Users\\Alice\\AppData\\Roaming\\mihomo-party\\cores'
}))

vi.mock('../utils/logger', () => ({
  managerLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

vi.mock('./mihomoApi', () => ({
  getAxios: vi.fn()
}))

const tasklistOutput = [
  '"MihomoTray.exe","1001","Console","1","10,000 K"',
  '"mihomo.exe","1002","Console","1","20,000 K"',
  '"mihomo.exe","1003","Console","1","20,000 K"',
  '"Mihomo-Smart.exe","1004","Console","1","20,000 K"',
  '"mihomo-helper.exe","1005","Console","1","20,000 K"',
  '"mihomo.exe","1006","Services","0","20,000 K"'
].join('\r\n')

function mockExecFile(processInfo: unknown, powershellError?: Error): void {
  mocks.execFile.mockImplementation(
    (file: string, _args: string[], _options: unknown, callback) => {
      if (file === 'tasklist') {
        callback(null, { stdout: tasklistOutput, stderr: '' })
      } else if (powershellError) {
        callback(powershellError)
      } else {
        callback(null, { stdout: JSON.stringify(processInfo), stderr: '' })
      }
    }
  )
}

describe('cleanupWindowsNamedPipes', () => {
  let killSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    const exited = new Set<number>()
    killSpy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (exited.has(pid)) throw Object.assign(new Error(), { code: 'ESRCH' })
      if (signal === 'SIGTERM') exited.add(pid)
      return true
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    killSpy.mockRestore()
  })

  function terminatedPids(): number[] {
    return killSpy.mock.calls
      .filter(([, signal]) => signal === 'SIGTERM')
      .map(([pid]) => pid as number)
  }

  it('blocks startup if a signalled bundled core never exits', async () => {
    vi.useFakeTimers()
    mockExecFile({
      Id: 1004,
      Path: 'C:\\Program Files\\Clash Party\\resources\\sidecar\\mihomo-smart.exe'
    })
    killSpy.mockImplementation(() => true)
    const cleanup = expect(cleanupWindowsNamedPipes()).rejects.toThrow(
      'still running after termination: 1004'
    )
    await vi.advanceTimersByTimeAsync(3000)
    await cleanup
    expect(terminatedPids()).toEqual([1004])
  })

  it('only terminates bundled core executables', async () => {
    mockExecFile([
      { Id: 1002, Path: 'C:\\Program Files\\Clash Party\\resources\\sidecar\\mihomo.exe' },
      { Id: 1003, Path: 'D:\\tools\\mihomo\\mihomo.exe' },
      { Id: 1004, Path: 'c:\\program files\\clash party\\resources\\sidecar\\MIHOMO-SMART.EXE' },
      { Id: 1006, Path: null }
    ])

    await cleanupWindowsNamedPipes()

    expect(terminatedPids()).toEqual([1002, 1004, 1006])
    const powershellArgs = mocks.execFile.mock.calls.find(([file]) => file === 'powershell')?.[1]
    expect(powershellArgs?.join(' ')).toContain('Get-Process -Id 1002,1003,1004,1006')
  })

  it("leaves cores in other signed-in users' sessions alone", async () => {
    // Session 1 is this app's session, session 2 belongs to another signed-in user.
    const stdout = [
      `"Clash Party.exe","${process.pid}","Console","1","90,000 K"`,
      '"mihomo.exe","2001","Console","1","20,000 K"',
      '"mihomo.exe","2002","RDP-Tcp#0","2","20,000 K"',
      '"mihomo.exe","2003","","3","20,000 K"',
      '"mihomo.exe","2004","Services","0","20,000 K"'
    ].join('\r\n')
    mocks.execFile.mockImplementation(
      (file: string, _args: string[], _options: unknown, callback) => {
        if (file === 'tasklist') callback(null, { stdout, stderr: '' })
        // Paths of other users' processes cannot be read, which used to make them targets.
        else
          callback(null, { stdout: JSON.stringify([2001, 2004].map((Id) => ({ Id, Path: null }))) })
      }
    )

    await cleanupWindowsNamedPipes()

    expect(terminatedPids()).toEqual([2001, 2004])
    const powershellArgs = mocks.execFile.mock.calls.find(([file]) => file === 'powershell')?.[1]
    expect(powershellArgs?.join(' ')).toContain('Get-Process -Id 2001,2004 ')
  })

  it('skips process inspection when no core executable is running', async () => {
    mocks.execFile.mockImplementation(
      (_file: string, _args: string[], _options: unknown, callback) =>
        callback(null, { stdout: '"MihomoTray.exe","1001","Console","1","10,000 K"', stderr: '' })
    )

    await cleanupWindowsNamedPipes(true)

    expect(mocks.execFile).toHaveBeenCalledTimes(1)
    expect(terminatedPids()).toEqual([])
  })

  it('falls back to exact executable names when paths cannot be inspected', async () => {
    mockExecFile(null, new Error('powershell unavailable'))

    await cleanupWindowsNamedPipes()

    expect(terminatedPids()).toEqual([1002, 1003, 1004, 1006])
  })
})
