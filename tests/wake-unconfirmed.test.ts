/**
 * A wake whose start prompt lands in the composer but is never confirmed as
 * submitted. The fake CLI always submits, so this drives the real `wake` against
 * an in-memory runtime instead: one composer line that holds typed text and,
 * until a test says otherwise, ignores Enter.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'fs'
import path from 'path'
import { withServer, type HarnessContext } from './helpers/harness'
import { wake, getStatus } from '@lib/lifecycle'
import { reconcileOnce } from '@lib/reconciler'
import { notifyAgent, pendingNotifications, setNotifyTimingForTests } from '@lib/notify'
import { status, unsentStartPrompt } from '@lib/state'
import { setRuntime, TmuxRuntime } from '@lib/agent-runtime'
import { ComposerRuntime } from './helpers/composer-runtime'
import { getDb } from '@lib/db'

async function mkAgent(ctx: HarnessContext, provider = 'fake'): Promise<string> {
  const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
  const r = await ctx.operatorFetch('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: 'alice', provider, workingDirectory: dir, startPrompt: 'You are ${agentName}. Wait for the lead.' }),
  })
  expect(r.status).toBe(201)
  return (await r.json()).id
}

afterEach(() => {
  setRuntime(new TmuxRuntime())
  vi.restoreAllMocks()
})

describe('wake with a start prompt that is never confirmed', () => {
  it('ends at needs-attention, audits it, and logs why', async () => {
    await withServer(async (ctx) => {
      const rt = new ComposerRuntime()
      setRuntime(rt)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const id = await mkAgent(ctx)

      const r = await wake('alice', {}, 'human')
      expect(r.status).toBe(200)
      expect(getStatus(id)).toBe('needs-attention')
      expect(rt.composer).toBe('You are alice. Wait for the lead.') // typed, never submitted

      const row = getDb().prepare(`SELECT detail FROM audit WHERE action = 'wake' ORDER BY id DESC LIMIT 1`).get() as { detail: string }
      expect(JSON.parse(row.detail)).toMatchObject({ result: 'start-prompt-unconfirmed' })

      const logged = warn.mock.calls.map((c) => String(c[0]))
      expect(logged.some((m) => m.includes('prompt still held for tmux/alice'))).toBe(true)
      expect(logged.some((m) => m.startsWith('[wake] alice: the start prompt could not be confirmed'))).toBe(true)
      expect(logged.join('\n')).not.toContain('Wait for the lead') // the prompt itself is never logged
    })
  }, 30_000)
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function until(fn: () => boolean, ms = 6000): Promise<void> {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out')
    await sleep(50)
  }
}

/** Wake alice so her start prompt sits unconfirmed: needs-attention, prompt still in the composer. */
async function stuckAgent(ctx: HarnessContext): Promise<{ id: string; rt: ComposerRuntime }> {
  const rt = new ComposerRuntime()
  setRuntime(rt)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const id = await mkAgent(ctx)
  await wake('alice', {}, 'human')
  expect(getStatus(id)).toBe('needs-attention')
  return { id, rt }
}

/** The operator presses Enter in the terminal and the CLI starts a turn. */
function submitByHand(rt: ComposerRuntime): void {
  rt.composer = ''
  rt.above.push('❯ You are alice. Wait for the lead.', '✶ Thinking…')
}

describe('needs-attention after an unconfirmed start prompt', () => {
  it('stays put while the prompt sits unsent, even when a busy line shows', async () => {
    await withServer(async (ctx) => {
      const { id, rt } = await stuckAgent(ctx)
      await reconcileOnce()
      expect(getStatus(id)).toBe('needs-attention')
      rt.above.push('✶ Thinking…') // busy, but our prompt is still in the composer
      await reconcileOnce()
      expect(getStatus(id)).toBe('needs-attention')
    })
  }, 30_000)

  it('comes back online once the prompt is submitted by hand and a turn runs', async () => {
    await withServer(async (ctx) => {
      const { id, rt } = await stuckAgent(ctx)
      rt.composer = '' // submitted, but no turn seen yet
      await reconcileOnce()
      expect(getStatus(id)).toBe('needs-attention')
      submitByHand(rt)
      await reconcileOnce()
      expect(getStatus(id)).toBe('online')
      expect(unsentStartPrompt.has(id)).toBe(false)
    })
  }, 30_000)

  it('stays at needs-attention when an empty composer is below a quoted turn indicator', async () => {
    await withServer(async (ctx) => {
      const { id, rt } = await stuckAgent(ctx)
      rt.composer = ''
      rt.above.push('● The capture showed "✶ Thinking…" and "esc to interrupt".')
      await reconcileOnce()
      expect(getStatus(id)).toBe('needs-attention')
      expect(unsentStartPrompt.has(id)).toBe(true)
    })
  }, 30_000)

  it('recognizes manual Codex submission with an extra row before the status line', async () => {
    await withServer(async (ctx) => {
      const rt = new ComposerRuntime()
      setRuntime(rt)
      const id = await mkAgent(ctx, 'codex')
      rt.sessions.add('alice')
      ctx.liveAgentToken(id, 'alice')
      status.set(id, 'needs-attention')
      unsentStartPrompt.set(id, 'You are alice. Wait for the lead.')
      const working = fs.readFileSync(path.join(__dirname, 'fixtures', 'codex-prompts', 'negative-busy.txt'), 'utf8')
      vi.spyOn(rt, 'capturePane').mockResolvedValue(working.replace('\n  GPT-6-Sol high ·', '\n  Extra status information\n  GPT-6-Sol high ·'))

      await reconcileOnce()
      expect(getStatus(id)).toBe('online')
      expect(unsentStartPrompt.has(id)).toBe(false)
    })
  })

  it('holds a notice until the agent is online again, then delivers it', async () => {
    await withServer(async (ctx) => {
      setNotifyTimingForTests({ retryMs: 200 })
      const { id, rt } = await stuckAgent(ctx)
      const sentBefore = rt.sent.length
      notifyAgent('alice', { id: 'm-1', from: 'bob', subject: 'build is green' })
      await sleep(800) // several retries
      expect(pendingNotifications('alice')).toBe(1)
      expect(rt.sent.slice(sentBefore)).toEqual([]) // nothing typed over the unsent prompt

      submitByHand(rt)
      await reconcileOnce()
      expect(getStatus(id)).toBe('online')
      rt.above.pop() // the turn ends: idle again
      rt.enterSubmits = true
      await until(() => pendingNotifications('alice') === 0)
      expect(rt.submitted).toEqual(['[MESSAGE] From: bob — build is green — run: spinflip read m-1'])
    })
  }, 30_000)

  it('leaves an agent whose CLI never got ready (no start prompt typed) for a restart', async () => {
    await withServer(async (ctx) => {
      const rt = new ComposerRuntime()
      rt.enterSubmits = true
      setRuntime(rt)
      const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
      const r = await ctx.operatorFetch('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'alice', provider: 'fake', workingDirectory: dir }) })
      const id = (await r.json()).id
      await wake('alice', {}, 'human')
      status.set(id, 'needs-attention') // as a wake that timed out leaves it
      rt.above.push('✶ Thinking…')
      await reconcileOnce()
      expect(getStatus(id)).toBe('needs-attention')
    })
  }, 30_000)
})
