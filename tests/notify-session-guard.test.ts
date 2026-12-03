/**
 * A notice delivery that is still retrying when the agent leaves its session must
 * stop typing. Before the guard it kept going: after the CLI quit its keys went to
 * the shell, and during a restart its clearing keys could reach the new session's
 * shell and wipe the launch line.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import { withServer } from './helpers/harness'
import { wake, getStatus } from '@lib/lifecycle'
import { notifyAgent, pendingNotifications, setNotifyTimingForTests } from '@lib/notify'
import { setRuntime, TmuxRuntime } from '@lib/agent-runtime'
import { status } from '@lib/state'
import { revokeAgent } from '@lib/tokens'
import { ComposerRuntime } from './helpers/composer-runtime'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function until(fn: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out')
    await sleep(20)
  }
}

afterEach(() => setRuntime(new TmuxRuntime()))

describe('notice delivery and the session it started in', () => {
  for (const [what, leave] of [
    ['the agent starts waking again (a restart)', (id: string) => status.set(id, 'waking')],
    ['the session token is revoked (hibernate)', (id: string) => revokeAgent(id)],
  ] as const) {
    it(`stops typing once ${what}`, async () => {
      await withServer(async (ctx) => {
        setNotifyTimingForTests({ retryMs: 200 })
        const rt = new ComposerRuntime()
        rt.enterSubmits = true // no start prompt, but let wake's own keys through
        setRuntime(rt)
        const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
        const r = await ctx.operatorFetch('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'alice', provider: 'fake', workingDirectory: dir }) })
        const id = (await r.json()).id
        await wake('alice', {}, 'human')
        expect(getStatus(id)).toBe('online')

        rt.enterSubmits = false // the notice lands but is never confirmed, so it keeps retrying
        notifyAgent('alice', { id: 'm-1', from: 'bob', subject: 'hello' })
        await until(() => rt.composer.includes('[MESSAGE]'))
        leave(id)
        const sentAtLeave = rt.sent.length
        await sleep(2500) // longer than the Enter retries and a queue retry
        expect(rt.sent.slice(sentAtLeave)).toEqual([])
        // Once the reconciler has moved it off online, the next attempt drops the notice.
        await until(() => pendingNotifications('alice') === 0, 5000)
        expect(rt.sent.slice(sentAtLeave)).toEqual([])
      })
    }, 30_000)
  }

  it('does not requeue an unconfirmed notice after sending Enter', async () => {
    await withServer(async (ctx) => {
      setNotifyTimingForTests({ retryMs: 100 })
      const rt = new ComposerRuntime()
      rt.enterSubmits = true
      setRuntime(rt)
      const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
      const r = await ctx.operatorFetch('/api/agents', {
        method: 'POST',
        body: JSON.stringify({ name: 'alice', provider: 'fake', workingDirectory: dir }),
      })
      expect(r.status).toBe(201)
      await wake('alice', {}, 'human')

      const capture = rt.capturePane.bind(rt)
      vi.spyOn(rt, 'capturePane').mockImplementation(async () => (rt.submitted.length ? 'UI redrawing' : await capture()))
      const text = '[MESSAGE] From: bob — hello — run: spinflip read m-1'
      rt.sent.length = 0
      notifyAgent('alice', { id: 'm-1', from: 'bob', subject: 'hello' })
      await until(() => pendingNotifications('alice') === 0, 12_000)
      expect(rt.sent).toEqual(['C-u', text, 'Enter'])
      expect(rt.submitted).toEqual([text])
    })
  }, 20_000)

  it('redelivers a notice that stayed in the composer through every Enter', async () => {
    await withServer(async (ctx) => {
      setNotifyTimingForTests({ retryMs: 100 })
      const rt = new ComposerRuntime()
      setRuntime(rt)
      const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
      const r = await ctx.operatorFetch('/api/agents', {
        method: 'POST',
        body: JSON.stringify({ name: 'alice', provider: 'fake', workingDirectory: dir }),
      })
      expect(r.status).toBe(201)
      await wake('alice', {}, 'human')

      const text = '[MESSAGE] From: bob — hello — run: spinflip read m-1'
      const sendText = rt.sendText.bind(rt)
      vi.spyOn(rt, 'sendText').mockImplementation(async (name, keys, opts) => {
        if (keys === text && rt.sent.includes(text)) rt.enterSubmits = true
        await sendText(name, keys, opts)
      })
      rt.sent.length = 0
      notifyAgent('alice', { id: 'm-1', from: 'bob', subject: 'hello' })
      await until(() => pendingNotifications('alice') === 0, 12_000)
      expect(rt.sent).toEqual(['C-u', text, 'Enter', 'Enter', 'Enter', 'Enter', 'C-u', text, 'Enter'])
      expect(rt.submitted).toEqual([text])
    })
  }, 20_000)
})

describe('notice delivery when a turn starts after the initial idle check', () => {
  it.each([
    ['before clearing', 3, []],
    ['before typing', 4, ['C-u']],
  ] as const)(
    'defers when Codex starts working %s',
    async (_when, busyCapture, permittedWrites) => {
      await withServer(async (ctx) => {
        setNotifyTimingForTests({ retryMs: 200 })
        const rt = new ComposerRuntime()
        rt.enterSubmits = true
        setRuntime(rt)
        const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
        const r = await ctx.operatorFetch('/api/agents', {
          method: 'POST',
          body: JSON.stringify({ name: 'alice', provider: 'codex', workingDirectory: dir }),
        })
        const id = (await r.json()).id
        await wake('alice', {}, 'human')
        expect(getStatus(id)).toBe('online')

        rt.sent.length = 0
        const captureIdle = rt.capturePane.bind(rt)
        const working = fs.readFileSync(path.join(__dirname, 'fixtures', 'codex-prompts', 'negative-busy.txt'), 'utf8')
        let captures = 0
        let busy = true
        const capture = vi.spyOn(rt, 'capturePane').mockImplementation(async () => {
          if (++captures >= busyCapture && busy) return working
          return `${await captureIdle()}\n  GPT-6-Sol high · /home/user/project`
        })
        notifyAgent('alice', { id: 'm-1', from: 'bob', subject: 'hello' })
        await until(() => capture.mock.calls.length > busyCapture) // the denied write led to another delivery attempt
        expect(rt.sent).toEqual(permittedWrites)
        expect(pendingNotifications('alice')).toBe(1)

        busy = false
        await until(() => pendingNotifications('alice') === 0)
        expect(rt.submitted).toEqual(['[MESSAGE] From: bob — hello — run: spinflip read m-1'])
      })
    },
    30_000,
  )
})
