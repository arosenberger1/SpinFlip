import { describe, it, expect, afterEach } from 'vitest'
import { execFileSync } from 'child_process'
import { shellQuote, quoteArg, splitArgs } from '@lib/shell'
import { getProvider, listProviders, paneHasBlockingPrompt } from '@lib/providers'
import { fakeProvider } from '@lib/providers/fake'
import { TmuxRuntime } from '@lib/agent-runtime'
import { getConfig } from '@lib/config'
import { withServer } from './helpers/harness'

const bash = (cmd: string) => execFileSync('bash', ['-c', cmd], { encoding: 'utf8' })

describe('shellQuote / splitArgs', () => {
  it('quotes spaces, quotes and $ so the shell passes them through unchanged', () => {
    const argv = ['printf', '%s|', 'a b', "it's", '$HOME', '$(id)', '`x`', '"dq"', '']
    expect(bash(shellQuote(argv))).toBe(`a b|it's|$HOME|$(id)|\`x\`|"dq"||`)
    expect(quoteArg("'")).toBe(`''\\'''`)
  })

  it('splits flags with quotes and escapes, without expansion', () => {
    expect(splitArgs('--a 1  --b "two words" \'$HOME\' c\\ d')).toEqual(['--a', '1', '--b', 'two words', '$HOME', 'c d'])
    expect(splitArgs('"" x')).toEqual(['', 'x'])
    expect(splitArgs('')).toEqual([])
    expect(splitArgs(undefined)).toEqual([])
    expect(() => splitArgs('"open')).toThrow(/unterminated/)
  })
})

describe('provider registry', () => {
  afterEach(() => {
    delete process.env.SPINFLIP_ENABLE_FAKE_PROVIDER
  })

  it('offers the fake provider only when enabled', () => {
    expect(listProviders().map((p) => p.id)).not.toContain('fake')
    expect(() => getProvider('fake')).toThrow()
    process.env.SPINFLIP_ENABLE_FAKE_PROVIDER = '1'
    expect(listProviders().map((p) => p.id)).toContain('fake')
    expect(getProvider('fake').exitSequence).toEqual([{ text: '/exit' }, { key: 'Enter' }])
    expect(() => getProvider('nope')).toThrow()
  })

  it('paneHasBlockingPrompt looks only at the last 40 lines', () => {
    const prompt = 'Allow this action? [1] Yes [2] No\nchoice: '
    expect(paneHasBlockingPrompt(fakeProvider, `some output\n${prompt}\n\n`)).toBe(true)
    expect(paneHasBlockingPrompt(fakeProvider, 'received: Allow this action? [1] Yes [2] No\n› ')).toBe(false)
    const old = `${prompt}\n${'line\n'.repeat(45)}› `
    expect(paneHasBlockingPrompt(fakeProvider, old)).toBe(false)
  })

  it('GET /api/providers lists ids, permission modes and whether each can compact', async () => {
    await withServer(async (ctx) => {
      const body = await (await ctx.operatorFetch('/api/providers')).json()
      expect(body.providers).toContainEqual({ id: 'fake', permissionModes: [], canCompact: true })
    })
  })
})

const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

describe.skipIf(!hasTmux)('bin/fake-agent.mjs', () => {
  it('echoes lines, runs !commands, shows a blocking prompt and exits on /exit', async () => {
    const rt = new TmuxRuntime()
    const pane = () => rt.capturePane('fake', 60)
    const until = async (fn: (p: string) => boolean) => {
      for (let i = 0; i < 100; i++) {
        const p = await pane()
        if (fn(p)) return p
        await new Promise((r) => setTimeout(r, 50))
      }
      throw new Error(`timed out; pane:\n${await pane()}`)
    }
    try {
      process.env.SPINFLIP_ENABLE_FAKE_PROVIDER = '1'
      await rt.createSession('fake', getConfig().home, {})
      await rt.sendText('fake', shellQuote(getProvider('fake').buildCommand({} as never)), { enter: true })
      await until((p) => /^›\s*$/m.test(p)) // tmux trims the trailing space
      await rt.sendText('fake', 'hello there', { enter: true })
      await until((p) => p.includes('received: hello there'))
      await rt.sendText('fake', '!echo $((6*7))', { enter: true })
      await until((p) => /^42$/m.test(p))
      await rt.sendText('fake', '!prompt', { enter: true })
      expect(paneHasBlockingPrompt(fakeProvider, await until((p) => p.includes('choice:')))).toBe(true)
      await rt.sendText('fake', '1', { enter: true })
      // Answered: the prompt text is still on screen but no longer open.
      expect(paneHasBlockingPrompt(fakeProvider, await until((p) => p.includes('chose: yes')))).toBe(false)
      await rt.sendText('fake', '/exit', { enter: true })
      for (let i = 0; i < 100 && (await rt.paneCurrentCommand('fake')) === 'node'; i++) await new Promise((r) => setTimeout(r, 50))
      expect(await rt.paneCurrentCommand('fake')).toMatch(/^(bash|zsh|sh|dash)$/)
    } finally {
      delete process.env.SPINFLIP_ENABLE_FAKE_PROVIDER
    }
  }, 20_000)
})
