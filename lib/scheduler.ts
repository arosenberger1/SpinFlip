/**
 * The scheduler: every 15 s, start the runs
 * of Active tasks that have come due, and record every run in the
 * schedule_runs table and the audit log.
 *
 * A run does what the agent's state calls for:
 *   hibernated                          → wake it with the task prompt instead of the start prompt
 *   online                              → type the prompt once it's idle (deliverPrompt, ≤ 30 min)
 *   waking                              → wait for the wake to finish, then act on the new state
 *   exited, orphaned, needs-attention   → restart it with the task prompt
 *
 * When is a run due? The task's latest scheduled time at or before now, if it's
 * later than both the last recorded (non-manual) run and the task's last edit
 * (so creating, editing or re-enabling a task never fires a time that already
 * passed). A run less than an hour late runs (as `catch-up` if it's more than
 * a couple of ticks late, e.g. after the server or the PC was down); one an
 * hour or more late is recorded as `missed`. Only the latest due time is ever
 * looked at, so a backlog is never replayed. A task whose previous run is still
 * pending records the new one as `skipped`.
 */
import crypto from 'crypto'
import type { Agent, ScheduledTask, ScheduleRun, ScheduleRunOutcome, ScheduleRunTrigger } from '@shared/types'
import { getDb, paginate, type Page } from '@lib/db'
import { audit } from '@lib/audit'
import { getAgent } from '@lib/agents'
import { getSchedule, listSchedules } from '@lib/schedules'
import { latestDueAtOrBefore } from '@lib/schedule-time'
import { getStatus, renderStartPrompt, restart, wake, type LifecycleResult } from '@lib/lifecycle'
import { deliverPrompt } from '@lib/notify'
import { notFound, ok, serviceError, type ServiceResult } from '@lib/service-errors'

export const SCHEDULER_INTERVAL_MS = 15_000
/** A due run at least this late is recorded as missed instead of run. */
export const CATCH_UP_LIMIT_MS = 60 * 60 * 1000
/** How long a run waits for another wake of the same agent to finish. */
const WAKING_WAIT_MS = 5 * 60 * 1000

let now: () => number = Date.now
let timer: NodeJS.Timeout | null = null
let ticking: Promise<void> | null = null
/** Runs in progress, by task id. */
const inFlight = new Map<string, Promise<void>>()

// ---------------------------------------------------------------------------
// Run records
// ---------------------------------------------------------------------------

type RunRow = {
  id: string
  task_id: string
  task_name: string
  agent: string
  trigger: ScheduleRunTrigger
  due_at: string
  started_at: string | null
  finished_at: string | null
  outcome: ScheduleRunOutcome
  reason: string | null
}

const RUN_COLUMNS = 'id, task_id, task_name, agent, trigger, due_at, started_at, finished_at, outcome, reason'

function toRun(r: RunRow): ScheduleRun {
  return {
    id: r.id,
    taskId: r.task_id,
    taskName: r.task_name,
    agent: r.agent,
    trigger: r.trigger,
    dueAt: r.due_at,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    outcome: r.outcome,
    reason: r.reason,
  }
}

const iso = (ms: number) => new Date(ms).toISOString()

function agentLabel(task: ScheduledTask): string {
  return getAgent(task.agentId)?.name ?? task.agentId
}

function insertRun(task: ScheduledTask, trigger: ScheduleRunTrigger, dueAt: number, outcome: ScheduleRunOutcome, reason?: string): string {
  const id = crypto.randomUUID()
  const at = iso(now())
  const finished = outcome === 'pending' ? null : at
  getDb()
    .prepare(`INSERT INTO schedule_runs (${RUN_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, task.id, task.name, agentLabel(task), trigger, iso(dueAt), outcome === 'pending' ? at : null, finished, outcome, reason ?? null)
  if (outcome !== 'pending') auditRun(task, trigger, id, outcome, reason)
  return id
}

function finishRun(task: ScheduledTask, trigger: ScheduleRunTrigger, runId: string, outcome: ScheduleRunOutcome, reason?: string): void {
  getDb()
    .prepare(`UPDATE schedule_runs SET outcome = ?, reason = ?, finished_at = ? WHERE id = ?`)
    .run(outcome, reason ?? null, iso(now()), runId)
  auditRun(task, trigger, runId, outcome, reason)
}

/** One audit row per finished run: who (scheduler, or human for Run now), which agent, never the prompt. */
function auditRun(task: ScheduledTask, trigger: ScheduleRunTrigger, runId: string, outcome: ScheduleRunOutcome, reason?: string): void {
  audit('schedule', trigger === 'manual' ? 'human' : 'scheduler', {
    target: agentLabel(task),
    detail: { task: task.name, taskId: task.id, runId, trigger, outcome, ...(reason ? { reason } : {}) },
  })
}

/** A task's runs, newest due first, paginated. */
export function listRuns(taskId: string, opts: { limit?: number; cursor?: string | null } = {}): Page<ScheduleRun> {
  const page = paginate<RunRow>(getDb(), {
    table: 'schedule_runs',
    columns: RUN_COLUMNS,
    where: 'task_id = ?',
    params: [taskId],
    timeCol: 'due_at',
    idCol: 'id',
    limit: opts.limit,
    cursor: opts.cursor,
  })
  return { items: page.items.map(toRun), nextCursor: page.nextCursor }
}

/** The task's most recent run (by due time), or null. */
export function lastRun(taskId: string): ScheduleRun | null {
  return listRuns(taskId, { limit: 1 }).items[0] ?? null
}

/** The latest due time already accounted for by a scheduled, catch-up or missed run. */
function lastRecordedDue(taskId: string): number {
  const row = getDb().prepare(`SELECT MAX(due_at) AS due FROM schedule_runs WHERE task_id = ? AND trigger != 'manual'`).get(taskId) as { due: string | null }
  return row.due ? Date.parse(row.due) : -Infinity
}

/** At startup: a run left pending by a crash or stop can't finish any more. */
export function failInterruptedRuns(): number {
  const rows = getDb().prepare(`SELECT ${RUN_COLUMNS} FROM schedule_runs WHERE outcome = 'pending'`).all() as RunRow[]
  for (const r of rows) {
    const task = getSchedule(r.task_id) ?? ({ id: r.task_id, name: r.task_name, agentId: r.agent } as ScheduledTask)
    finishRun(task, r.trigger, r.id, 'failed', 'the server stopped before the run finished')
  }
  return rows.length
}

// ---------------------------------------------------------------------------
// Running a task
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function lifecycleOutcome(r: ServiceResult<LifecycleResult>, verb: string): { outcome: ScheduleRunOutcome; reason?: string } {
  if (r.status >= 400) {
    const msg = (r.data as { message?: string } | undefined)?.message ?? `status ${r.status}`
    return { outcome: 'failed', reason: `could not ${verb} the agent: ${msg}` }
  }
  const s = (r.data as LifecycleResult).status
  if (s === 'online') return { outcome: 'delivered' }
  return { outcome: 'failed', reason: `the agent is ${s} after the ${verb} (open its terminal to see why)` }
}

/** Do what the agent's state calls for; returns the run's outcome. */
async function execute(task: ScheduledTask): Promise<{ outcome: ScheduleRunOutcome; reason?: string }> {
  const opts = { prompt: task.prompt, ...(task.workingDirectory ? { workingDirectory: task.workingDirectory } : {}) }
  for (let attempt = 0; attempt < 3; attempt++) {
    const agent: Agent | undefined = getAgent(task.agentId)
    if (!agent) return { outcome: 'failed', reason: 'the agent no longer exists' }
    const s = getStatus(agent.id)
    if (s === 'waking') {
      const until = Date.now() + WAKING_WAIT_MS
      while (getStatus(agent.id) === 'waking' && Date.now() < until) await sleep(500)
      if (getStatus(agent.id) === 'waking') return { outcome: 'failed', reason: 'the agent was still waking after 5 minutes' }
      continue // act on the new state
    }
    if (s === 'hibernated') {
      const r = await wake(agent.id, opts, 'scheduler')
      // Woken by someone else in the meantime: deliver to the running session instead.
      if (r.status < 400 && (r.data as LifecycleResult).alreadyRunning) continue
      return lifecycleOutcome(r, 'wake')
    }
    if (s === 'online') {
      const prompt = renderStartPrompt(task.prompt, agent, task.workingDirectory ?? agent.workingDirectory)
      const r = await deliverPrompt(agent.name, prompt)
      return { outcome: r.outcome === 'unconfirmed' ? 'failed' : r.outcome, ...(r.reason ? { reason: r.reason } : {}) }
    }
    // exited, orphaned, needs-attention
    return lifecycleOutcome(await restart(agent.id, 'scheduler', opts), 'restart')
  }
  return { outcome: 'failed', reason: 'the agent kept changing state' }
}

/** Start a run (recorded as pending) and finish it in the background. */
function startRun(task: ScheduledTask, trigger: ScheduleRunTrigger, dueAt: number): string {
  const runId = insertRun(task, trigger, dueAt, 'pending')
  const p = (async () => {
    let result: { outcome: ScheduleRunOutcome; reason?: string }
    try {
      result = await execute(task)
    } catch (err) {
      console.error(`[scheduler] task ${task.name} failed:`, err)
      result = { outcome: 'failed', reason: (err as Error).message || 'unexpected error' }
    }
    try {
      finishRun(task, trigger, runId, result.outcome, result.reason)
    } catch (err) {
      console.error(`[scheduler] recording task ${task.name} failed:`, err) // e.g. the database closed at shutdown
    }
  })().finally(() => {
    if (inFlight.get(task.id) === p) inFlight.delete(task.id)
  })
  inFlight.set(task.id, p)
  return runId
}

/**
 * One pass: start every Active task that has come due. The first pass after
 * the server starts is what catches up runs missed while it was down.
 */
export async function schedulerTick(): Promise<void> {
  const t = now()
  let tasks: ScheduledTask[]
  try {
    tasks = listSchedules()
  } catch (err) {
    console.error('[scheduler] cannot read schedules.json:', (err as Error).message)
    return
  }
  for (const task of tasks) {
    if (!task.enabled) continue
    let due: number
    try {
      due = latestDueAtOrBefore(task, t)
    } catch (err) {
      console.error(`[scheduler] task ${task.name}:`, (err as Error).message)
      continue
    }
    if (due <= Math.max(lastRecordedDue(task.id), Date.parse(task.updatedAt))) continue
    const late = t - due
    const trigger: ScheduleRunTrigger = late > 2 * SCHEDULER_INTERVAL_MS ? 'catch-up' : 'schedule'
    if (late >= CATCH_UP_LIMIT_MS) {
      insertRun(task, trigger, due, 'missed', `due ${Math.floor(late / 60_000)} minutes ago; SpinFlip was not running (or the PC was asleep)`)
    } else if (inFlight.has(task.id)) {
      insertRun(task, trigger, due, 'skipped', 'the previous run was still pending')
    } else {
      startRun(task, trigger, due)
    }
  }
}

/**
 * Run now (the operator's button): starts at once, also for a Disabled task.
 * Refused while the task already has a run in progress.
 */
export function runNow(taskIdOrName: string): ServiceResult<{ runId: string }> {
  const task = getSchedule(taskIdOrName)
  if (!task) return notFound('Scheduled task', taskIdOrName)
  if (inFlight.has(task.id)) return serviceError('invalid_state', `${task.name} already has a run in progress`, 409)
  return ok({ runId: startRun(task, 'manual', now()) }, 202)
}

/** True while the task has a run in progress. */
export function isRunning(taskId: string): boolean {
  return inFlight.has(taskId)
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

/** Fail interrupted runs, run the startup pass (catch-up), then tick every interval. Ticks never overlap. */
export function startScheduler(intervalMs = SCHEDULER_INTERVAL_MS): void {
  stopScheduler()
  try {
    failInterruptedRuns()
  } catch (err) {
    console.error('[scheduler] could not fail interrupted runs:', err)
  }
  const tick = () => {
    if (ticking) return
    ticking = schedulerTick()
      .catch((err) => console.error('[scheduler] tick failed:', err))
      .finally(() => {
        ticking = null
      })
  }
  tick()
  timer = setInterval(tick, intervalMs)
  timer.unref()
}

export function stopScheduler(): void {
  if (timer) clearInterval(timer)
  timer = null
}

/** Wait for every run in progress to finish (tests and diagnostics). */
export async function waitForScheduledRuns(): Promise<void> {
  while (inFlight.size || ticking) await Promise.allSettled([...inFlight.values(), ticking])
}

/** Tests: drive the scheduler's clock (null restores Date.now). */
export function setSchedulerClockForTests(fn: (() => number) | null): void {
  now = fn ?? Date.now
}
