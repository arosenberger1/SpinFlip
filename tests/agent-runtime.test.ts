/**
 * TmuxRuntime, with lib/tmux mocked: checks the exact argv each operation sends
 * (argv only, exact-match `=name` targets).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { mockTmux } = vi.hoisted(() => ({ mockTmux: vi.fn() }))

vi.mock('@lib/tmux', () => ({
  tmux: mockTmux,
  tmuxSync: vi.fn(),
  tmuxAttachArgs: (name: string) => ['-L', 'sock', 'attach-session', '-t', name],
}))

import { TmuxRuntime } from '@lib/agent-runtime'

let runtime: TmuxRuntime
let calls: string[][]

beforeEach(() => {
  vi.clearAllMocks()
  runtime = new TmuxRuntime()
  calls = []
  mockTmux.mockImplementation(async (args: string[]) => {
    calls.push(args)
    return ''
  })
})

describe('TmuxRuntime argv', () => {
  it('createSession passes cwd, size and each env var as -e', async () => {
    await runtime.createSession('alice', '/home/user/project', { A: '1', B: 'x y' })
    expect(calls[0]).toEqual(['new-session', '-d', '-s', 'alice', '-c', '/home/user/project', '-x', '200', '-y', '50', '-e', 'A=1', '-e', 'B=x y'])
  })

  it('sendText types literally after "--", then Enter separately', async () => {
    await runtime.sendText('alice', '-l; rm -rf / $(x)', { enter: true })
    expect(calls).toEqual([
      ['send-keys', '-t', '=alice:', '-l', '--', '-l; rm -rf / $(x)'],
      ['send-keys', '-t', '=alice:', 'Enter'],
    ])
  })

  it('unsetEnvironment uses -u (delete), not -r', async () => {
    await runtime.unsetEnvironment('alice', 'SPINFLIP_TOKEN')
    expect(calls[0]).toEqual(['set-environment', '-u', '-t', '=alice', 'SPINFLIP_TOKEN'])
  })

  it('captures the visible pane by default and includes scrollback when requested', async () => {
    await runtime.capturePane('alice')
    await runtime.capturePane('alice', 12)
    expect(calls).toEqual([
      ['capture-pane', '-p', '-t', '=alice:'],
      ['capture-pane', '-p', '-t', '=alice:', '-S', '-12'],
    ])
  })

  it('listSessionNames parses names and returns [] when tmux fails', async () => {
    mockTmux.mockResolvedValueOnce('alice\nbob\n')
    expect(await runtime.listSessionNames()).toEqual(['alice', 'bob'])
    mockTmux.mockRejectedValueOnce(new Error('no server running'))
    expect(await runtime.listSessionNames()).toEqual([])
  })

  it('getAttachCommand targets the exact session on the SpinFlip socket', () => {
    expect(runtime.getAttachCommand('alice')).toEqual({
      command: 'tmux',
      args: ['-L', 'sock', 'attach-session', '-t', '=alice'],
    })
  })
})
