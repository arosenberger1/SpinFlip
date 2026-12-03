/**
 * Real tmux, on this test worker's private socket (tests/setup.ts sets
 * SPINFLIP_TMUX_SOCKET). Skipped when tmux isn't installed.
 */
import { describe, it, expect, afterAll } from 'vitest'
import { execFileSync } from 'child_process'
import os from 'os'
import { tmux, tmuxEnv } from '@lib/tmux'
import { TmuxRuntime, sessionExistsSync } from '@lib/agent-runtime'

const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

afterAll(async () => {
  if (hasTmux) await tmux(['kill-server']).catch(() => {})
})

describe.skipIf(!hasTmux)('lib/tmux on a dedicated socket', () => {
  it('uses the test socket, not the default one', () => {
    expect(process.env.SPINFLIP_TMUX_SOCKET).toMatch(/^sf-test-/)
  })

  it('creates a session with -e env, then unsets it from the session environment', async () => {
    const rt = new TmuxRuntime()
    await rt.createSession('envtest', os.tmpdir(), { FOO: 'bar' })
    expect(await rt.sessionExists('envtest')).toBe(true)
    expect(sessionExistsSync('envtest')).toBe(true)
    expect((await tmux(['show-environment', '-t', '=envtest', 'FOO'])).trim()).toBe('FOO=bar')

    await rt.unsetEnvironment('envtest', 'FOO')
    await expect(tmux(['show-environment', '-t', '=envtest', 'FOO'])).rejects.toThrow()
    expect((await tmux(['show-environment', '-t', '=envtest'])).split('\n')).not.toContain('FOO=bar')

    await rt.killSession('envtest')
    expect(await rt.sessionExists('envtest')).toBe(false)
  })

  it('targets sessions by exact name (no prefix matching)', async () => {
    const rt = new TmuxRuntime()
    await rt.createSession('prefixlong', os.tmpdir(), {})
    expect(await rt.sessionExists('prefix')).toBe(false)
    expect(await rt.listSessionNames()).toContain('prefixlong')
    await rt.killSession('prefixlong')
  })

  it('types text literally and reads it back from the pane', async () => {
    const rt = new TmuxRuntime()
    await rt.createSession('typing', os.tmpdir(), {})
    await rt.sendText('typing', "echo 'a b' $((20+1)) ; echo done", { enter: true })
    let pane = ''
    // Wait for the output, not the typed line: 'a b 21' appears only once the shell has run it.
    for (let i = 0; i < 100 && !pane.includes('a b 21'); i++) {
      await new Promise((r) => setTimeout(r, 50))
      pane = await rt.capturePane('typing', 50)
    }
    expect(pane).toContain('a b 21')
    expect(await rt.paneCurrentCommand('typing')).toMatch(/sh$/)
    await rt.killSession('typing')
  })

  it('keeps SPINFLIP_* and TMUX out of the environment tmux starts with', () => {
    process.env.SPINFLIP_SECRET_PROBE = 'x'
    try {
      const env = tmuxEnv()
      expect(env.SPINFLIP_SECRET_PROBE).toBeUndefined()
      expect(env.TMUX).toBeUndefined()
      expect(env.PATH).toBe(process.env.PATH)
    } finally {
      delete process.env.SPINFLIP_SECRET_PROBE
    }
  })
})
