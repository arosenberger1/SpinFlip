/** Scheduled task routes: operator only, views, validation, run history paging. */
import { describe, it, expect, afterEach } from 'vitest'
import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'
import { withServer, type HarnessContext } from './helpers/harness'
import { waitForScheduledRuns } from '@lib/scheduler'
import { hibernate } from '@lib/lifecycle'
import { getDb } from '@lib/db'
import type { AgentView, ScheduledTaskView } from '@shared/types'

const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

const json = (body: unknown, method = 'POST'): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

const task = (extra: Record<string, unknown> = {}) => ({
  name: 'nightly',
  agentId: 'alice',
  time: '09:00',
  days: ['mon', 'wed', 'fri'],
  timeZone: 'America/Chicago',
  prompt: 'run the report',
  ...extra,
})

async function mkAgent(ctx: HarnessContext, name = 'alice', provider = 'claude'): Promise<AgentView> {
  const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
  const r = await ctx.operatorFetch('/api/agents', json({ name, provider, workingDirectory: dir }))
  expect(r.status).toBe(201)
  return (await r.json()) as AgentView
}

afterEach(async () => {
  await waitForScheduledRuns()
})

describe('schedule routes', () => {
  it('operator: create, list, get, patch, delete, with next and last run in the view', async () => {
    await withServer(async (ctx) => {
      const a = await mkAgent(ctx)
      const c = await ctx.operatorFetch('/api/schedules', json(task()))
      expect(c.status).toBe(201)
      const v = (await c.json()) as ScheduledTaskView
      expect(v).toMatchObject({ name: 'nightly', agentId: a.id, agentName: 'alice', days: ['mon', 'wed', 'fri'], enabled: true, lastRun: null, running: false })
      // The next run is a Mon/Wed/Fri at 09:00 Chicago time, in the future.
      const next = Date.parse(v.nextRunAt!)
      expect(next).toBeGreaterThan(Date.now())
      const local = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Chicago',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(next)
      expect(local).toMatch(/^(Mon|Wed|Fri),? 09:00$/)

      const list = (await (await ctx.operatorFetch('/api/schedules')).json()) as { schedules: ScheduledTaskView[] }
      expect(list.schedules.map((s) => s.name)).toEqual(['nightly'])
      expect((await (await ctx.operatorFetch('/api/schedules/nightly')).json()).id).toBe(v.id)

      const p = await ctx.operatorFetch(`/api/schedules/${v.id}`, json({ enabled: false, name: 'nightly report' }, 'PATCH'))
      expect(p.status).toBe(200)
      expect(await p.json()).toMatchObject({ name: 'nightly report', enabled: false, nextRunAt: null })

      expect((await ctx.operatorFetch('/api/schedules/nightly%20report', { method: 'DELETE' })).status).toBe(200)
      expect((await ctx.operatorFetch(`/api/schedules/${v.id}`)).status).toBe(404)
    })
  })

  it('validation errors name the field; duplicates are 409; unknown ids are 404 everywhere', async () => {
    await withServer(async (ctx) => {
      await mkAgent(ctx)
      for (const [extra, field] of [
        [{ time: '25:00' }, 'time'],
        [{ agentId: 'nobody' }, 'agentId'],
        [{ days: [] }, 'days'],
        [{ timeZone: 'Nowhere/Land' }, 'timeZone'],
      ] as const) {
        const r = await ctx.operatorFetch('/api/schedules', json(task(extra)))
        expect(r.status).toBe(400)
        expect((await r.json()).error.field).toBe(field)
      }
      expect((await ctx.operatorFetch('/api/schedules', json(task()))).status).toBe(201)
      expect((await ctx.operatorFetch('/api/schedules', json(task()))).status).toBe(409)
      const bad = await ctx.operatorFetch('/api/schedules/nightly', json({ time: '9am' }, 'PATCH'))
      expect((await bad.json()).error.field).toBe('time')
      for (const [method, p] of [
        ['GET', ''],
        ['PATCH', ''],
        ['DELETE', ''],
        ['POST', '/run'],
        ['GET', '/runs'],
      ]) {
        const init: RequestInit = method === 'PATCH' ? json({ enabled: false }, 'PATCH') : { method }
        expect((await ctx.operatorFetch(`/api/schedules/nope${p}`, init)).status, `${method} ${p}`).toBe(404)
      }
    })
  })

  it('pages the run history, newest due first, and rejects a bad cursor', async () => {
    await withServer(async (ctx) => {
      await mkAgent(ctx)
      const v = (await (await ctx.operatorFetch('/api/schedules', json(task()))).json()) as ScheduledTaskView
      const ins = getDb().prepare(
        `INSERT INTO schedule_runs (id, task_id, task_name, agent, trigger, due_at, outcome, reason) VALUES (?, ?, 'nightly', 'alice', 'schedule', ?, ?, ?)`,
      )
      for (let i = 1; i <= 5; i++) ins.run(`r${i}`, v.id, `2026-11-0${i}T15:00:00.000Z`, i === 5 ? 'missed' : 'delivered', i === 5 ? 'late' : null)
      const p1 = await (await ctx.operatorFetch(`/api/schedules/${v.id}/runs?limit=2`)).json()
      expect(p1.items.map((r: { id: string }) => r.id)).toEqual(['r5', 'r4'])
      expect(p1.items[0]).toMatchObject({ taskId: v.id, outcome: 'missed', reason: 'late', trigger: 'schedule' })
      const p2 = await (await ctx.operatorFetch(`/api/schedules/${v.id}/runs?limit=2&cursor=${p1.nextCursor}`)).json()
      expect(p2.items.map((r: { id: string }) => r.id)).toEqual(['r3', 'r2'])
      const p3 = await (await ctx.operatorFetch(`/api/schedules/${v.id}/runs?limit=2&cursor=${p2.nextCursor}`)).json()
      expect(p3).toMatchObject({ items: [{ id: 'r1' }], nextCursor: null })
      expect((await ctx.operatorFetch(`/api/schedules/${v.id}/runs?cursor=garbage`)).status).toBe(400)
      // The view's last run is the newest.
      expect((await (await ctx.operatorFetch(`/api/schedules/${v.id}`)).json()).lastRun).toMatchObject({ id: 'r5', outcome: 'missed' })
    })
  })

  it('an agent token gets 403 on every schedule route', async () => {
    await withServer(async (ctx) => {
      const a = await mkAgent(ctx)
      expect((await ctx.operatorFetch('/api/schedules', json(task()))).status).toBe(201)
      const t = ctx.liveAgentToken(a.id, a.name)
      const calls: [string, string, RequestInit?][] = [
        ['GET', '/api/schedules'],
        ['POST', '/api/schedules', json(task({ name: 'mine' }))],
        ['GET', '/api/schedules/nightly'],
        ['PATCH', '/api/schedules/nightly', json({ enabled: false }, 'PATCH')],
        ['DELETE', '/api/schedules/nightly'],
        ['POST', '/api/schedules/nightly/run'],
        ['GET', '/api/schedules/nightly/runs'],
      ]
      for (const [method, p, init] of calls) {
        expect((await ctx.agentFetch(t, p, init ?? { method })).status, `${method} ${p}`).toBe(403)
      }
      const still = (await (await ctx.operatorFetch('/api/schedules/nightly')).json()) as ScheduledTaskView
      expect(still.enabled).toBe(true)
    })
  })

  it('deleting an agent reports how many scheduled tasks went with it', async () => {
    await withServer(async (ctx) => {
      const a = await mkAgent(ctx)
      await ctx.operatorFetch('/api/schedules', json(task()))
      await ctx.operatorFetch('/api/schedules', json(task({ name: 'weekly' })))
      const r = await ctx.operatorFetch('/api/agents/alice', { method: 'DELETE' })
      expect(await r.json()).toEqual({ deleted: a.id, schedules: 2, checkpoints: 0 })
      expect((await (await ctx.operatorFetch('/api/schedules')).json()).schedules).toEqual([])
    })
  })
})

describe.skipIf(!hasTmux)('schedule routes: Run now (fake provider)', () => {
  it('starts a run (202), refuses a second while it runs (409), and records it', async () => {
    await withServer(async (ctx) => {
      await mkAgent(ctx, 'alice', 'fake')
      const v = (await (await ctx.operatorFetch('/api/schedules', json(task({ enabled: false })))).json()) as ScheduledTaskView
      const r = await ctx.operatorFetch(`/api/schedules/${v.id}/run`, { method: 'POST' })
      expect(r.status).toBe(202)
      expect((await r.json()).runId).toMatch(/^[0-9a-f-]{36}$/)
      expect((await ctx.operatorFetch(`/api/schedules/${v.id}/run`, { method: 'POST' })).status).toBe(409)
      expect((await (await ctx.operatorFetch(`/api/schedules/${v.id}`)).json()).running).toBe(true)
      await waitForScheduledRuns()
      const after = (await (await ctx.operatorFetch(`/api/schedules/${v.id}`)).json()) as ScheduledTaskView
      expect(after).toMatchObject({ running: false, lastRun: { trigger: 'manual', outcome: 'delivered' } })
      await hibernate('alice', 'human')
    })
  }, 30_000)
})
