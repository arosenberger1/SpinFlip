/**
 * An online agent's activity: the reconciler reads each online
 * agent's visible pane for an open prompt (waiting) or a running turn (working),
 * else ready. The CLI captures are the same fixtures the busy and prompt checks use.
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'
import type { AgentView } from '@shared/types'
import { getProvider } from '@lib/providers'
import { paneActivity, reconcileOnce } from '@lib/reconciler'
import { hibernate, wake } from '@lib/lifecycle'
import { withServer, type HarnessContext } from './helpers/harness'

const fixture = (d: string, f: string) => fs.readFileSync(path.join(__dirname, 'fixtures', d, f), 'utf8')

describe('paneActivity', () => {
  it.each([
    ['claude', 'claude-prompts', 'permission-bash.txt', 'waiting'],
    ['claude', 'claude-prompts', 'question.txt', 'waiting'],
    ['claude', 'claude-prompts', 'negative-busy.txt', 'working'],
    ['claude', 'claude-prompts', 'negative-idle-after-turns.txt', 'ready'],
    ['codex', 'codex-prompts', 'approval-command.txt', 'waiting'],
    ['codex', 'codex-submit', 'state2a-working.txt', 'working'],
    ['codex', 'codex-prompts', 'negative-idle.txt', 'ready'],
    ['cursor', 'cursor-prompts', 'permission-shell.txt', 'waiting'],
    ['cursor', 'cursor-prompts', 'negative-working.txt', 'working'],
    ['cursor', 'cursor-prompts', 'negative-idle-after-turn.txt', 'ready'],
  ])('%s %s/%s → %s', (provider, dir, file, expected) => {
    expect(paneActivity(getProvider(provider), fixture(dir, file))).toBe(expected)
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

async function until(fn: () => boolean | Promise<boolean>, ms: number, what: string): Promise<void> {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > ms) throw new Error(`timed out after ${ms} ms waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

const view = async (ctx: HarnessContext): Promise<AgentView> => (await (await ctx.operatorFetch('/api/agents/alice')).json()) as AgentView
function type(ctx: HarnessContext, text: string): void {
  ctx.tmux(['send-keys', '-t', '=alice:', '-l', text])
  ctx.tmux(['send-keys', '-t', '=alice:', 'Enter'])
}
const pane = (ctx: HarnessContext) => ctx.tmux(['capture-pane', '-p', '-t', '=alice:'])

describe.skipIf(!hasTmux)('activity on the agent view (fake provider)', () => {
  it('ready, waiting while a prompt is open, working while a turn line shows; none once hibernated', async () => {
    await withServer(async (ctx) => {
      const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
      await ctx.operatorFetch('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'alice', provider: 'fake', workingDirectory: dir }) })
      expect((await view(ctx)).activity).toBeUndefined()
      await wake('alice', {}, 'human')
      const settle = async (want: string, what: string) =>
        until(
          async () => {
            await reconcileOnce()
            return (await view(ctx)).activity === want
          },
          5000,
          what,
        )
      await settle('ready', 'ready after wake')

      type(ctx, '!prompt')
      await until(() => pane(ctx).includes('choice:'), 5000, 'the fake prompt')
      await settle('waiting', 'waiting on the prompt')
      type(ctx, '1')
      await settle('ready', 'ready after answering')

      // The fake CLI has no turn line of its own; print a Claude-shaped one.
      type(ctx, `!printf '\\342\\234\\273 Pondering\\342\\200\\246\\n'`)
      await settle('working', 'working while the turn line shows')

      await hibernate('alice', 'human')
      await reconcileOnce()
      expect((await view(ctx)).activity).toBeUndefined()
    })
  }, 30_000)
})
