/**
 * The checkpoint handshake, against real
 * tmux with the fake agent, which answers `[SPINFLIP CHECKPOINT <id>]` requests
 * as its `.fake-checkpoint` file says.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'
import { getAgent } from '@lib/agents'
import { setRuntime, TmuxRuntime } from '@lib/agent-runtime'
import { getStatus, hibernate, restart, wake } from '@lib/lifecycle'
import { currentSessionId } from '@lib/tokens'
import { getDb } from '@lib/db'
import { getFlag } from '@lib/attention'
import { reconcileOnce } from '@lib/reconciler'
import { deliverPrompt, notifyAgent, pendingNotifications, setNotifyTimingForTests } from '@lib/notify'
import { acceptCheckpoint, hasOpenCheckpoint, requestCheckpoint, resetCheckpointsForTests, setCheckpointTimeoutForTests } from '@lib/checkpoint'
import { listCheckpoints } from '@lib/memory'
import { CHECKPOINT_SECTIONS } from '@shared/constants'
import { withServer, type HarnessContext } from './helpers/harness'
import { ComposerRuntime } from './helpers/composer-runtime'

const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

const VALID = CHECKPOINT_SECTIONS.map((s) => `## ${s}\nNone\n`).join('\n')

afterEach(() => {
  resetCheckpointsForTests()
  setCheckpointTimeoutForTests(null)
  setNotifyTimingForTests(null)
  setRuntime(new TmuxRuntime())
})

async function until(fn: () => boolean, ms: number, what = 'condition'): Promise<void> {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error(`timed out after ${ms} ms waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

/** An online fake agent whose checkpoint answers follow `mode`. */
async function onlineAgent(ctx: HarnessContext, mode = 'valid'): Promise<{ dir: string; id: string }> {
  setNotifyTimingForTests({ retryMs: 250 })
  const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
  fs.writeFileSync(path.join(dir, '.fake-checkpoint'), mode)
  await ctx.operatorFetch('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'alice', provider: 'fake', workingDirectory: dir }) })
  expect((await wake('alice', {}, 'human')).data).toMatchObject({ status: 'online' })
  await new Promise((r) => setTimeout(r, 400))
  return { dir, id: getAgent('alice')!.id }
}

const pane = (ctx: HarnessContext) => ctx.tmux(['capture-pane', '-p', '-t', '=alice:', '-S', '-'])
const auditCount = (action: string) => (getDb().prepare('SELECT COUNT(*) AS n FROM audit WHERE action = ?').get(action) as { n: number }).n

/** A follow-up that only counts its runs. */
function counter() {
  const runs: string[] = []
  return { runs, then: async (sessionId: string) => void runs.push(sessionId) }
}

describe.skipIf(!hasTmux)('checkpoint handshake (fake provider)', () => {
  it('an accepted save runs the follow-up once; a repeat save, another session or a wrong id get 409', async () => {
    await withServer(async (ctx) => {
      const { id } = await onlineAgent(ctx, 'none')
      const c = counter()
      const r = requestCheckpoint(getAgent(id)!, 'hibernate', 'SpinFlip is about to hibernate you.', c.then)
      expect(r.status).toBe(200)
      const chk = (r.data as { checkpointId: string }).checkpointId
      await until(() => pane(ctx).includes(`checkpoint requested: ${chk}`), 5000, 'the request in the pane')
      const session = currentSessionId(id)!
      const agent = getAgent(id)!
      expect(requestCheckpoint(agent, 'hibernate', 'again', c.then).status).toBe(409)
      expect(acceptCheckpoint(agent, session, 'chk-000000000000', VALID).status).toBe(409)
      expect(acceptCheckpoint(agent, 'another-session', chk, VALID).status).toBe(409)
      expect(acceptCheckpoint(agent, session, chk, VALID).status).toBe(201)
      expect(acceptCheckpoint(agent, session, chk, VALID).status).toBe(409)
      await until(() => c.runs.length === 1, 2000, 'the follow-up')
      await new Promise((r) => setTimeout(r, 200))
      expect(c.runs).toEqual([session])
      expect(listCheckpoints(id)[0]).toMatchObject({ id: chk, reason: 'hibernate', sessionId: session })
      expect(hasOpenCheckpoint(id)).toBe(false)
      await hibernate('alice', 'human')
    })
  }, 30_000)

  it('the fake agent answers through the CLI; a rejected save may be retried once', async () => {
    await withServer(async (ctx) => {
      const { id } = await onlineAgent(ctx, 'retry')
      const c = counter()
      requestCheckpoint(getAgent(id)!, 'threshold', 'Your context is at 76%.', c.then)
      await until(() => c.runs.length === 1, 10_000, 'the follow-up after a retry')
      await until(() => /checkpoint: saved checkpoint chk-/.test(pane(ctx)), 5000, 'the CLI output')
      expect(pane(ctx)).toContain('checkpoint failed: validation_failed')
      expect(auditCount('checkpoint_rejected')).toBe(1)
      expect(auditCount('checkpoint_saved')).toBe(1)
      expect(getFlag(id)).toBeUndefined()
      await hibernate('alice', 'human')
    })
  }, 30_000)

  it('accepts the agent save after request submission could not be confirmed', async () => {
    await withServer(async (ctx) => {
      const rt = new ComposerRuntime()
      rt.enterSubmits = true
      setRuntime(rt)
      const { id } = await onlineAgent(ctx, 'none')
      const agent = getAgent(id)!
      const session = currentSessionId(id)!
      const c = counter()
      const capture = rt.capturePane.bind(rt)
      vi.spyOn(rt, 'capturePane').mockImplementation(async () => {
        if (rt.submitted.length) throw new Error('capture interrupted after Enter')
        return capture()
      })

      const r = requestCheckpoint(agent, 'hibernate', 'SpinFlip is about to hibernate you.', c.then)
      expect(r.status).toBe(200)
      const chk = (r.data as { checkpointId: string }).checkpointId
      await until(() => pendingNotifications('alice') === 0, 5000, 'unconfirmed delivery to settle')
      expect(rt.submitted).toHaveLength(1)
      expect(rt.submitted[0]).toContain(`[SPINFLIP CHECKPOINT ${chk}]`)
      expect(hasOpenCheckpoint(id)).toBe(true)
      expect(getFlag(id)).toBeUndefined()

      expect(acceptCheckpoint(agent, session, chk, VALID).status).toBe(201)
      await until(() => c.runs.length === 1, 2000, 'the follow-up')
      expect(listCheckpoints(id)[0]).toMatchObject({ id: chk, reason: 'hibernate' })
      expect(hasOpenCheckpoint(id)).toBe(false)
    })
  }, 20_000)

  it('two rejections fail it: a flag, the status stays online, the follow-up never runs', async () => {
    await withServer(async (ctx) => {
      const { id } = await onlineAgent(ctx, 'invalid')
      const c = counter()
      requestCheckpoint(getAgent(id)!, 'hibernate', 'SpinFlip is about to hibernate you.', c.then)
      await until(() => !!getFlag(id), 10_000, 'the flag')
      expect(getFlag(id)).toBe('checkpoint not saved: it was rejected twice')
      expect(getStatus(id)).toBe('online')
      expect(auditCount('checkpoint_failed')).toBe(1)
      await new Promise((r) => setTimeout(r, 300))
      expect(c.runs).toEqual([])
      await hibernate('alice', 'human')
      expect(getFlag(id)).toBeUndefined() // cleared at hibernate
    })
  }, 30_000)

  it('a timeout flags the agent, keeps it online and delivers the held notices afterwards', async () => {
    await withServer(async (ctx) => {
      setCheckpointTimeoutForTests(2500)
      const { id } = await onlineAgent(ctx, 'none')
      const c = counter()
      requestCheckpoint(getAgent(id)!, 'threshold', 'Your context is at 80%.', c.then)
      await until(() => pane(ctx).includes('checkpoint requested'), 5000, 'the request')
      notifyAgent('alice', { id: 'm1', from: 'bob', subject: 'held notice' })
      await new Promise((r) => setTimeout(r, 1000))
      expect(pane(ctx)).not.toContain('held notice')
      await until(() => !!getFlag(id), 5000, 'the timeout')
      expect(getFlag(id)).toMatch(/^checkpoint not saved: no checkpoint was saved within/)
      expect(getStatus(id)).toBe('online')
      await until(() => pane(ctx).includes('held notice'), 5000, 'the held notice')
      expect(c.runs).toEqual([])
      await hibernate('alice', 'human')
    })
  }, 30_000)

  it('the request goes ahead of a held notice and a held scheduled prompt; they follow once it is saved', async () => {
    await withServer(async (ctx) => {
      const { dir, id } = await onlineAgent(ctx, 'valid')
      const done = path.join(dir, 'done')
      ctx.tmux(['send-keys', '-t', '=alice:', '-l', `/busy-until ${done}`])
      ctx.tmux(['send-keys', '-t', '=alice:', 'Enter'])
      await until(() => pane(ctx).includes('working 2'), 5000, 'busy')
      notifyAgent('alice', { id: 'm1', from: 'bob', subject: 'queued notice' })
      const scheduled = deliverPrompt('alice', 'scheduled prompt text')
      const c = counter()
      requestCheckpoint(getAgent(id)!, 'threshold', 'Your context is at 76%.', c.then)
      expect(pendingNotifications('alice')).toBe(3)
      fs.writeFileSync(done, '')
      await until(() => c.runs.length === 1, 10_000, 'the follow-up')
      expect(await scheduled).toEqual({ outcome: 'delivered' })
      await until(() => pane(ctx).includes('queued notice'), 5000, 'the notice')
      const p = pane(ctx)
      expect(p.indexOf('[SPINFLIP CHECKPOINT')).toBeLessThan(p.indexOf('queued notice'))
      expect(p.indexOf('[SPINFLIP CHECKPOINT')).toBeLessThan(p.indexOf('scheduled prompt text'))
      await hibernate('alice', 'human')
    })
  }, 40_000)

  it('a request still queued at the deadline is removed; a scheduled prompt waits and the agent is not restarted', async () => {
    await withServer(async (ctx) => {
      setCheckpointTimeoutForTests(2000)
      const { dir, id } = await onlineAgent(ctx, 'valid')
      ctx.tmux(['send-keys', '-t', '=alice:', '-l', `/busy-until ${path.join(dir, 'never')}`])
      ctx.tmux(['send-keys', '-t', '=alice:', 'Enter'])
      await until(() => pane(ctx).includes('working 2'), 5000, 'busy')
      const scheduled = deliverPrompt('alice', 'scheduled while held', { deadlineMs: 4000 })
      requestCheckpoint(getAgent(id)!, 'threshold', 'Your context is at 76%.', counter().then)
      await until(() => !!getFlag(id), 5000, 'the timeout')
      expect(pendingNotifications('alice')).toBe(1) // only the scheduled prompt is left
      expect(getStatus(id)).toBe('online')
      expect((await scheduled).outcome).toBe('skipped') // still busy at its own deadline
      expect(pane(ctx)).not.toContain('[SPINFLIP CHECKPOINT')
      await hibernate('alice', 'human')
    })
  }, 30_000)

  it('a plain hibernate, a restart or the session exiting cancels the request', async () => {
    await withServer(async (ctx) => {
      const { id } = await onlineAgent(ctx, 'none')
      const c = counter()
      const ask = () => requestCheckpoint(getAgent(id)!, 'hibernate', 'SpinFlip is about to hibernate you.', c.then)

      expect(ask().status).toBe(200)
      expect((await restart('alice', 'human')).data).toMatchObject({ status: 'online' })
      expect(hasOpenCheckpoint(id)).toBe(false)

      expect(ask().status).toBe(200)
      ctx.tmux(['send-keys', '-t', '=alice:', '-l', '/exit'])
      ctx.tmux(['send-keys', '-t', '=alice:', 'Enter'])
      await new Promise((r) => setTimeout(r, 800))
      await reconcileOnce()
      expect(hasOpenCheckpoint(id)).toBe(false)
      expect((await restart('alice', 'human')).data).toMatchObject({ status: 'online' })

      expect(ask().status).toBe(200)
      await hibernate('alice', 'human')
      expect(hasOpenCheckpoint(id)).toBe(false)
      expect(auditCount('checkpoint_cancelled')).toBe(3)
      expect(c.runs).toEqual([])
    })
  }, 40_000)

  it("a follow-up guarded by the session doesn't act on a newer session", async () => {
    await withServer(async (ctx) => {
      const { id } = await onlineAgent(ctx, 'none')
      const old = currentSessionId(id)
      expect(old, 'the first session has a token').toBeTruthy()
      const restarted = await restart('alice', 'human')
      const r = await hibernate('alice', 'human', { expectSessionId: old! })
      expect(r.status, `hibernate for the old session: ${JSON.stringify(r.data)}`).toBe(409)
      expect(currentSessionId(id)).not.toBe(old)
      // Under heavy load the restart's new session can fail to start; when it did start, it's untouched.
      if ((restarted.data as { status?: string } | undefined)?.status === 'online') expect(getStatus(id)).toBe('online')
      await hibernate('alice', 'human')
    })
  }, 30_000)
})
