/**
 * The context threshold trigger, against
 * real tmux with the fake agent: `/context <pct>` reports context use, and
 * `/compact` reports a third of it.
 */
import { describe, it, expect, afterEach } from 'vitest'
import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'
import { getAgent } from '@lib/agents'
import { getStatus, hibernate, wake } from '@lib/lifecycle'
import { currentSessionId } from '@lib/tokens'
import { getDb } from '@lib/db'
import { getFlag } from '@lib/attention'
import { setNotifyTimingForTests } from '@lib/notify'
import { acceptCheckpoint, hasOpenCheckpoint, resetCheckpointsForTests, setCheckpointTimeoutForTests } from '@lib/checkpoint'
import { LOOP_FLAG, onContextReport, resetThresholdsForTests } from '@lib/threshold'
import { listCheckpoints } from '@lib/memory'
import { CHECKPOINT_SECTIONS } from '@shared/constants'
import type { ContextThreshold } from '@shared/types'
import { withServer, type HarnessContext } from './helpers/harness'

const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

afterEach(() => {
  resetCheckpointsForTests()
  resetThresholdsForTests()
  setCheckpointTimeoutForTests(null)
  setNotifyTimingForTests(null)
})

const th = (thresholdPct: number, action: ContextThreshold['action'], enabled = true): ContextThreshold => ({ enabled, thresholdPct, action })

async function until(fn: () => boolean | Promise<boolean>, ms: number, what: string): Promise<void> {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > ms) throw new Error(`timed out after ${ms} ms waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

/** An online fake agent with these settings; returns helpers. */
async function setup(ctx: HarnessContext, settings: Record<string, unknown>, mode = 'valid') {
  setNotifyTimingForTests({ retryMs: 250 })
  const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
  fs.writeFileSync(path.join(dir, '.fake-checkpoint'), mode)
  await ctx.operatorFetch('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'alice', provider: 'fake', workingDirectory: dir, ...settings }) })
  expect((await wake('alice', {}, 'human')).data).toMatchObject({ status: 'online' })
  await new Promise((r) => setTimeout(r, 400))
  const id = getAgent('alice')!.id
  const type = (text: string) => {
    ctx.tmux(['send-keys', '-t', '=alice:', '-l', text])
    ctx.tmux(['send-keys', '-t', '=alice:', 'Enter'])
  }
  const pane = () => ctx.tmux(['capture-pane', '-p', '-t', '=alice:', '-S', '-', '-J'])
  const actions = () =>
    (getDb().prepare(`SELECT detail FROM audit WHERE action = 'threshold_action' ORDER BY id`).all() as { detail: string }[]).map((r) => JSON.parse(r.detail))
  return { dir, id, type, pane, actions }
}

describe.skipIf(!hasTmux)('context threshold (fake provider)', () => {
  it('memory on, compact: a checkpoint first, then the compact command', async () => {
    await withServer(async (ctx) => {
      const { id, type, pane, actions } = await setup(ctx, { contextThreshold: th(60, 'compact') })
      type('/context 72')
      await until(() => actions().length === 1, 15_000, 'the action')
      expect(actions()[0]).toEqual({ contextPct: 72, action: 'compact', checkpoint: true, outcome: 'done' })
      expect(listCheckpoints(id)[0]).toMatchObject({ reason: 'threshold', contextPct: 72 })
      await until(() => pane().includes('compacted (context 24%)'), 5000, 'the compact')
      await new Promise((r) => setTimeout(r, 500))
      expect(getFlag(id)).toBeUndefined()
      await hibernate('alice', 'human')
    })
  }, 40_000)

  it('memory on, restart: a checkpoint, then a new session that fetches memory; hibernate: hibernated', async () => {
    await withServer(async (ctx) => {
      const { id, type, actions } = await setup(ctx, { contextThreshold: th(60, 'restart') })
      const before = currentSessionId(id)
      type('/context 65')
      await until(() => actions().length === 1, 20_000, 'the restart')
      expect(actions()[0]).toMatchObject({ action: 'restart', checkpoint: true, outcome: 'done' })
      expect(currentSessionId(id)).not.toBe(before)
      expect(getStatus(id)).toBe('online')
      const p = ctx.tmux(['capture-pane', '-p', '-t', '=alice:', '-S', '-', '-J'])
      expect(p).toContain('received: Before acting on anything else, run `spinflip brief`')

      await ctx.operatorFetch('/api/agents/alice', { method: 'PATCH', body: JSON.stringify({ contextThreshold: th(60, 'hibernate') }) })
      type('/context 30') // the new session's first report: below, so armed
      await new Promise((r) => setTimeout(r, 500))
      type('/context 61')
      await until(() => getStatus(id) === 'hibernated', 20_000, 'the hibernate')
      expect(actions()[1]).toMatchObject({ action: 'hibernate', checkpoint: true, outcome: 'done' })
      expect(listCheckpoints(id).map((c) => c.reason)).toEqual(['threshold', 'threshold'])
    })
  }, 60_000)

  it('memory off: compact straight away, no checkpoint; a restart setting falls back to compact', async () => {
    await withServer(async (ctx) => {
      const { id, type, pane, actions } = await setup(ctx, { memory: false, contextThreshold: th(60, 'restart') })
      type('/context 90')
      await until(() => actions().length === 1, 10_000, 'the compact')
      expect(actions()[0]).toEqual({ contextPct: 90, action: 'compact', checkpoint: false, outcome: 'done' })
      await until(() => pane().includes('compacted (context 30%)'), 5000, 'the compact output')
      expect(pane()).not.toContain('[SPINFLIP CHECKPOINT')
      expect(listCheckpoints(id)).toEqual([])
      await hibernate('alice', 'human')
    })
  }, 40_000)

  it('a burst of reports over the threshold fires once; the default (threshold off) and a disabled threshold never fire', async () => {
    await withServer(async (ctx) => {
      const { id, actions } = await setup(ctx, {}, 'none')
      const agent = getAgent(id)!
      const session = currentSessionId(id)!
      for (let i = 0; i < 5; i++) onContextReport(agent, session, 95) // global default: off
      await new Promise((r) => setTimeout(r, 300))
      expect(hasOpenCheckpoint(id)).toBe(false)
      await ctx.operatorFetch('/api/agents/alice', { method: 'PATCH', body: JSON.stringify({ contextThreshold: th(60, 'compact', false) }) })
      onContextReport(getAgent(id)!, session, 95)
      expect(hasOpenCheckpoint(id)).toBe(false)
      await ctx.operatorFetch('/api/agents/alice', { method: 'PATCH', body: JSON.stringify({ contextThreshold: th(60, 'compact') }) })
      for (let i = 0; i < 5; i++) onContextReport(getAgent(id)!, session, 70 + i)
      expect(hasOpenCheckpoint(id)).toBe(true)
      const audits = getDb().prepare(`SELECT COUNT(*) AS n FROM audit WHERE action LIKE 'checkpoint%' OR action = 'threshold_action'`).get()
      expect(audits).toEqual({ n: 0 })
      expect(actions()).toEqual([])
      onContextReport(getAgent(id)!, session, undefined as unknown as number) // no figure: ignored
      await hibernate('alice', 'human')
    })
  }, 40_000)

  it('a failed checkpoint runs no action; a failed restart is flagged and audited', async () => {
    await withServer(async (ctx) => {
      setCheckpointTimeoutForTests(2000)
      const { id, type, actions } = await setup(ctx, { contextThreshold: th(60, 'restart') }, 'none')
      type('/context 70')
      await until(() => !!getFlag(id), 8000, 'the checkpoint failure')
      expect(getFlag(id)).toMatch(/^checkpoint not saved/)
      expect(actions()).toEqual([])
      expect(getStatus(id)).toBe('online')
      // Below the threshold re-arms and clears the flag.
      type('/context 10')
      await until(() => !getFlag(id), 5000, 'the re-arm')

      // Next time the checkpoint is saved, but the new session can't start (node rejects the flag).
      fs.writeFileSync(path.join(getAgent(id)!.workingDirectory, '.fake-checkpoint'), 'valid')
      await ctx.operatorFetch('/api/agents/alice', { method: 'PATCH', body: JSON.stringify({ cliArgs: '--no-such-node-flag' }) })
      type('/context 71')
      await until(() => actions().length === 1, 20_000, 'the restart attempt')
      expect(actions()[0]).toMatchObject({ action: 'restart', checkpoint: true, outcome: 'restart_failed' })
      expect(getFlag(id)).toMatch(/^threshold action failed: the restart/)
      await hibernate('alice', 'human')
    })
  }, 60_000)

  it('loop protection after a compact and after a restart; re-arming below clears it', async () => {
    await withServer(async (ctx) => {
      const { id, type, actions } = await setup(ctx, { memory: false, contextThreshold: th(20, 'compact') })
      type('/context 90') // compact → 30%, still at or above 20%
      await until(() => getFlag(id) === LOOP_FLAG, 10_000, 'loop protection after a compact')
      await until(() => actions().length === 1, 5000, 'the compact audit row')
      type('/context 50') // disarmed: no second action
      await new Promise((r) => setTimeout(r, 800))
      expect(actions()).toHaveLength(1)
      type('/context 10')
      await until(() => !getFlag(id), 5000, 're-arm')
      type('/context 40')
      await until(() => actions().length === 2, 10_000, 'a second compact after re-arming')

      // After a restart: the new session's first report is checked.
      await ctx.operatorFetch('/api/agents/alice', { method: 'PATCH', body: JSON.stringify({ memory: true, contextThreshold: th(60, 'restart') }) })
      type('/context 10')
      await new Promise((r) => setTimeout(r, 800))
      await until(() => getFlag(id) === undefined, 3000, 'no flag')
      type('/context 66')
      await until(() => actions().length === 3, 20_000, 'the restart')
      await new Promise((r) => setTimeout(r, 500))
      type('/context 66') // the new session starts too full
      await until(() => getFlag(id) === LOOP_FLAG, 5000, 'loop protection after a restart')
      expect(actions()).toHaveLength(3)
      await hibernate('alice', 'human')
    })
  }, 80_000)

  it('a settings change while the checkpoint is open does not cancel the action', async () => {
    await withServer(async (ctx) => {
      const { id, pane, actions } = await setup(ctx, { contextThreshold: th(60, 'compact') }, 'none')
      onContextReport(getAgent(id)!, currentSessionId(id)!, 75)
      await until(() => pane().includes('checkpoint requested'), 5000, 'the request')
      await ctx.operatorFetch('/api/agents/alice', { method: 'PATCH', body: JSON.stringify({ contextThreshold: th(60, 'compact', false) }) })
      const chk = /\[SPINFLIP CHECKPOINT (chk-[0-9a-f]{12})\]/.exec(pane())![1]
      const text = CHECKPOINT_SECTIONS.map((s) => `## ${s}\nNone\n`).join('\n')
      expect(acceptCheckpoint(getAgent(id)!, currentSessionId(id)!, chk, text).status).toBe(201)
      await until(() => actions().length === 1, 10_000, 'the action')
      expect(actions()[0]).toMatchObject({ action: 'compact', outcome: 'done' })
      await hibernate('alice', 'human')
    })
  }, 40_000)
})
