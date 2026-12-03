/**
 * Scheduled task routes: operator only. `:id` is a
 * task id or name.
 */
import type { Router, RouteContext } from '../router'
import { readJson, sendError, sendJson, sendResult } from '../http'
import { createSchedule, deleteSchedule, getSchedule, listSchedules, updateSchedule } from '@lib/schedules'
import { nextRunAfter } from '@lib/schedule-time'
import { isRunning, lastRun, listRuns, runNow } from '@lib/scheduler'
import { getAgent } from '@lib/agents'
import { InvalidCursorError } from '@lib/db'
import type { CreateScheduledTaskInput, ScheduledTask, ScheduledTaskView, UpdateScheduledTaskInput } from '@shared/types'

export function scheduleView(t: ScheduledTask, now = Date.now()): ScheduledTaskView {
  let nextRunAt: string | null = null
  if (t.enabled) {
    try {
      nextRunAt = new Date(nextRunAfter(t, now)).toISOString()
    } catch {
      // A hand-edited task the scheduler can't place; it shows no next run.
    }
  }
  return { ...t, agentName: getAgent(t.agentId)?.name ?? null, nextRunAt, lastRun: lastRun(t.id), running: isRunning(t.id) }
}

type Result = { status: number; data?: unknown }
const asView = (r: Result): Result => (r.status < 400 ? { status: r.status, data: scheduleView(r.data as ScheduledTask) } : r)

function notFound(ctx: RouteContext): void {
  sendError(ctx.res, 404, 'not_found', `Scheduled task '${ctx.params.id}' not found`)
}

export function registerScheduleRoutes(router: Router): void {
  router.addRoute({
    method: 'GET',
    path: '/api/schedules',
    auth: 'operator',
    handler: ({ res }) => sendJson(res, 200, { schedules: listSchedules().map((t) => scheduleView(t)) }),
  })

  router.addRoute({
    method: 'POST',
    path: '/api/schedules',
    auth: 'operator',
    handler: async ({ req, res }) => sendResult(res, asView(await createSchedule(await readJson<CreateScheduledTaskInput>(req)))),
  })

  router.addRoute({
    method: 'GET',
    path: '/api/schedules/:id',
    auth: 'operator',
    handler: (ctx) => {
      const t = getSchedule(ctx.params.id)
      if (!t) return notFound(ctx)
      sendJson(ctx.res, 200, scheduleView(t))
    },
  })

  router.addRoute({
    method: 'PATCH',
    path: '/api/schedules/:id',
    auth: 'operator',
    handler: async ({ req, res, params }) => sendResult(res, asView(await updateSchedule(params.id, await readJson<UpdateScheduledTaskInput>(req)))),
  })

  router.addRoute({
    method: 'DELETE',
    path: '/api/schedules/:id',
    auth: 'operator',
    handler: async ({ res, params }) => sendResult(res, await deleteSchedule(params.id)),
  })

  router.addRoute({
    method: 'POST',
    path: '/api/schedules/:id/run',
    auth: 'operator',
    handler: ({ res, params }) => sendResult(res, runNow(params.id)),
  })

  router.addRoute({
    method: 'GET',
    path: '/api/schedules/:id/runs',
    auth: 'operator',
    handler: (ctx) => {
      const t = getSchedule(ctx.params.id)
      if (!t) return notFound(ctx)
      const limit = ctx.query.get('limit')
      try {
        sendJson(ctx.res, 200, listRuns(t.id, { limit: limit ? Number(limit) : undefined, cursor: ctx.query.get('cursor') }))
      } catch (err) {
        if (err instanceof InvalidCursorError) return sendError(ctx.res, 400, 'invalid_cursor', err.message)
        throw err
      }
    },
  })
}
