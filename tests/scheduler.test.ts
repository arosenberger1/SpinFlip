/**
 * The scheduler against real tmux with the fake provider, driven
 * by a fake clock: each test sets the time and calls schedulerTick() itself.
 */
import { describe, it, expect, afterEach } from 'vitest'
import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'
import { withServer, type HarnessContext } from './helpers/harness'
import { failInterruptedRuns, lastRun, listRuns, runNow, schedulerTick, setSchedulerClockForTests, waitForScheduledRuns } from '@lib/scheduler'
import { createSchedule, updateSchedule } from '@lib/schedules'
import { getStatus, hibernate, wake } from '@lib/lifecycle'
import { reconcileOnce } from '@lib/reconciler'
import { setNotifyTimingForTests } from '@lib/notify'
import { getAgent } from '@lib/agents'
import { getDb } from '@lib/db'
import type { CreateScheduledTaskInput, ScheduledTask } from '@shared/types'

const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

const DAY = 24 * 3600 * 1000
const MIN = 60 * 1000
/**
 * The first 09:00 UTC at least two hours from now: later than any task's
 * createdAt/updatedAt in these tests, with no other 09:00 in between (taking
 * tomorrow's date instead left today's 09:00 to count as missed when the tests
 * ran between 00:00 and 09:00 UTC).
 */
const tomorrow9 = () => {
  const now = new Date()
  let t = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 9, 0)
  while (t < now.getTime() + 2 * 60 * MIN) t += DAY
  return t
}

afterEach(async () => {
  await waitForScheduledRuns()
  setSchedulerClockForTests(null)
  setNotifyTimingForTests(null)
})

async function mkAgent(ctx: HarnessContext, name = 'alice'): Promise<void> {
  const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
  const r = await ctx.operatorFetch('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name, provider: 'fake', workingDirectory: dir, startPrompt: 'hello from ${agentName}' }),
  })
  expect(r.status).toBe(201)
}

async function mkTask(extra: Partial<CreateScheduledTaskInput> = {}): Promise<ScheduledTask> {
  const r = await createSchedule({
    name: 'nightly',
    agentId: 'alice',
    time: '09:00',
    days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
    timeZone: 'UTC',
    prompt: 'task for ${agentName}',
    ...extra,
  })
  expect(r.status, JSON.stringify(r.data)).toBe(201)
  return r.data as ScheduledTask
}

const pane = (ctx: HarnessContext, name = 'alice') => ctx.tmux(['capture-pane', '-p', '-t', `=${name}:`, '-S', '-'])
const type = (ctx: HarnessContext, text: string) => {
  ctx.tmux(['send-keys', '-t', '=alice:', '-l', text])
  ctx.tmux(['send-keys', '-t', '=alice:', 'Enter'])
}
async function until(fn: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 100))
  }
}
async function tickAt(ms: number): Promise<void> {
  setSchedulerClockForTests(() => ms)
  await schedulerTick()
}
const runs = (t: ScheduledTask) => listRuns(t.id).items

describe.skipIf(!hasTmux)('scheduler (fake provider, fake clock)', () => {
  it('a due task wakes a hibernated agent with the task prompt only, and records the run and an audit row', async () => {
    await withServer(async (ctx) => {
      await mkAgent(ctx)
      const t = await mkTask()
      await tickAt(tomorrow9() - MIN) // not due yet
      expect(runs(t)).toEqual([])
      await tickAt(tomorrow9() + 20_000)
      await waitForScheduledRuns()
      expect(runs(t)).toMatchObject([{ trigger: 'schedule', outcome: 'delivered', dueAt: new Date(tomorrow9()).toISOString(), agent: 'alice' }])
      await until(() => pane(ctx).includes('received: task for alice'))
      await new Promise((r) => setTimeout(r, 1000))
      expect(pane(ctx)).not.toContain('hello from')
      await tickAt(tomorrow9() + 40_000) // the same due time never runs twice
      expect(runs(t)).toHaveLength(1)

      const rows = getDb().prepare(`SELECT actor, target, detail FROM audit WHERE action = 'schedule'`).all() as {
        actor: string
        target: string
        detail: string
      }[]
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ actor: 'scheduler', target: 'alice' })
      expect(JSON.parse(rows[0].detail)).toMatchObject({ task: 'nightly', trigger: 'schedule', outcome: 'delivered' })
      const wakeRow = getDb().prepare(`SELECT actor, detail FROM audit WHERE action = 'wake'`).get() as { actor: string; detail: string }
      expect(wakeRow.actor).toBe('scheduler')
      for (const r of getDb().prepare(`SELECT detail FROM audit`).all() as { detail: string | null }[]) {
        expect(r.detail ?? '').not.toContain('task for')
      }
      await hibernate('alice', 'human')
    })
  }, 40_000)

  it('an awake agent gets the prompt typed in; a Disabled task does not run; Run now runs even a Disabled task', async () => {
    await withServer(async (ctx) => {
      await mkAgent(ctx)
      await wake('alice', {}, 'human')
      const t = await mkTask({ enabled: false })
      await tickAt(tomorrow9() + 20_000)
      expect(runs(t)).toEqual([])

      const r = runNow(t.id)
      expect(r.status).toBe(202)
      expect(runNow(t.id).status).toBe(409) // one run at a time
      await waitForScheduledRuns()
      expect(lastRun(t.id)).toMatchObject({ trigger: 'manual', outcome: 'delivered' })
      await until(() => pane(ctx).includes('received: task for alice'))
      const row = getDb().prepare(`SELECT actor FROM audit WHERE action = 'schedule'`).get() as { actor: string }
      expect(row.actor).toBe('human')
      expect(runNow('nope').status).toBe(404)
      // A manual run doesn't count as a scheduled one: once enabled, the next due time still runs.
      await updateSchedule(t.id, { enabled: true })
      await tickAt(tomorrow9() + 20_000)
      await waitForScheduledRuns()
      expect(runs(t).map((r) => `${r.trigger}:${r.outcome}`)).toEqual(['manual:delivered', 'schedule:delivered']) // newest due first: the manual run is due at the (fake) now, 09:00:20
      await hibernate('alice', 'human')
    })
  }, 40_000)

  it('catches up a run under an hour late once, records an older one as missed, never a backlog', async () => {
    await withServer(async (ctx) => {
      await mkAgent(ctx)
      const t = await mkTask()
      await tickAt(tomorrow9() + 30 * MIN)
      await waitForScheduledRuns()
      expect(runs(t)).toMatchObject([{ trigger: 'catch-up', outcome: 'delivered' }])
      await hibernate('alice', 'human')

      // Three days later, two hours past the time: one missed row, nothing run.
      await tickAt(tomorrow9() + 3 * DAY + 2 * 60 * MIN)
      await waitForScheduledRuns()
      const all = runs(t)
      expect(all).toHaveLength(2)
      expect(all[0]).toMatchObject({ outcome: 'missed', dueAt: new Date(tomorrow9() + 3 * DAY).toISOString() })
      expect(all[0].reason).toMatch(/120 minutes ago/)
      expect(getStatus(getAgent('alice')!.id)).toBe('hibernated')
      await tickAt(tomorrow9() + 3 * DAY + 3 * 60 * MIN)
      expect(runs(t)).toHaveLength(2)
    })
  }, 40_000)

  it('a run that comes due while the previous one is pending is skipped', async () => {
    await withServer(async (ctx) => {
      setNotifyTimingForTests({ retryMs: 200 })
      await mkAgent(ctx)
      await wake('alice', {}, 'human')
      type(ctx, '!prompt') // blocks delivery
      await until(() => /choice:\s*$/.test(pane(ctx).trimEnd()), 3000)
      const t = await mkTask()
      await tickAt(tomorrow9() + 20_000)
      expect(runs(t)).toMatchObject([{ outcome: 'pending' }])
      await tickAt(tomorrow9() + DAY + 20_000)
      expect(runs(t)).toMatchObject([{ outcome: 'skipped', reason: 'the previous run was still pending' }, { outcome: 'pending' }])
      type(ctx, '1') // answer the permission prompt: the first run delivers
      await waitForScheduledRuns()
      expect(runs(t)[1]).toMatchObject({ outcome: 'delivered' })
      await hibernate('alice', 'human')
    })
  }, 40_000)

  it('restarts an exited agent with the task prompt and directory', async () => {
    await withServer(async (ctx) => {
      await mkAgent(ctx)
      await wake('alice', {}, 'human')
      type(ctx, '/exit') // the fake CLI quits; the shell stays
      const id = getAgent('alice')!.id
      for (let i = 0; i < 40 && getStatus(id) !== 'exited'; i++) {
        await reconcileOnce()
        await new Promise((r) => setTimeout(r, 100))
      }
      expect(getStatus(id)).toBe('exited')
      const dir = fs.mkdtempSync(path.join(ctx.home, 'task-dir-'))
      const t = await mkTask({ workingDirectory: dir })
      await tickAt(tomorrow9() + 20_000)
      await waitForScheduledRuns()
      expect(runs(t)).toMatchObject([{ outcome: 'delivered' }])
      expect(getStatus(id)).toBe('online')
      await until(() => pane(ctx).includes('received: task for alice'))
      expect(ctx.tmux(['display-message', '-p', '-t', '=alice:', '#{pane_current_path}']).trim()).toBe(fs.realpathSync(dir))
      await hibernate('alice', 'human')
    })
  }, 40_000)

  it('creating, editing or enabling a task never fires a time that already passed', async () => {
    await withServer(async (ctx) => {
      await mkAgent(ctx)
      // A time two minutes ago (UTC): due before the task existed, and only 2 minutes late.
      const past = new Date(Date.now() - 2 * MIN)
      const hhmm = `${String(past.getUTCHours()).padStart(2, '0')}:${String(past.getUTCMinutes()).padStart(2, '0')}`
      const t = await mkTask({ time: hhmm, enabled: false })
      await updateSchedule(t.id, { enabled: true })
      await tickAt(Date.now())
      expect(runs(t)).toEqual([])
      // The next day's time does run.
      await tickAt(Date.parse(new Date(past.getTime() + DAY).toISOString().slice(0, 16) + ':00Z') + 20_000)
      expect(runs(t)).toHaveLength(1)
      await waitForScheduledRuns()
      await hibernate('alice', 'human')
    })
  }, 30_000)

  it('a run left pending by a stop is failed at startup', async () => {
    await withServer(async (ctx) => {
      await mkAgent(ctx)
      const t = await mkTask()
      getDb()
        .prepare(
          `INSERT INTO schedule_runs (id, task_id, task_name, agent, trigger, due_at, started_at, outcome) VALUES ('r1', ?, 'nightly', 'alice', 'schedule', ?, ?, 'pending')`,
        )
        .run(t.id, new Date().toISOString(), new Date().toISOString())
      expect(failInterruptedRuns()).toBe(1)
      expect(runs(t)).toMatchObject([{ id: 'r1', outcome: 'failed', reason: 'the server stopped before the run finished' }])
      expect(failInterruptedRuns()).toBe(0)
    })
  }, 30_000)
})
