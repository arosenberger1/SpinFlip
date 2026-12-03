/**
 * Scheduled tasks repository: $SPINFLIP_HOME/schedules.json. Same crash-safe JSON store as agents.json and teams.json.
 * A task refers to its agent by id, so renaming the agent keeps it; deleting
 * the agent deletes its tasks (`removeSchedulesForAgent`).
 */
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import type { CreateScheduledTaskInput, DefinitionsHealth, ScheduledTask, UpdateScheduledTaskInput, Weekday } from '@shared/types'
import { MAX_SCHEDULE_NAME_CHARS, MAX_SCHEDULE_PROMPT_CHARS, WEEKDAYS } from '@shared/constants'
import { getConfig } from '@lib/config'
import { nowIso } from '@lib/db'
import { invalidField, missingField, nameTaken, notFound, ok, type ServiceResult } from '@lib/service-errors'
import type { ValidationResult } from '@lib/json-store'
import { isUuid, storeErrorResult, storeFor } from '@lib/definitions'
import { getAgent, listAgents } from '@lib/agents'

export interface SchedulesFile {
  version: 1
  schedules: ScheduledTask[]
}

const UNKNOWN_AGENT = 'unknown agent id'

const KEY_ORDER = [
  'version',
  'schedules',
  'id',
  'name',
  'agentId',
  'time',
  'days',
  'timeZone',
  'prompt',
  'workingDirectory',
  'enabled',
  'createdAt',
  'updatedAt',
]

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/

// Control characters other than tab and newline; a name gets none at all.
const PROMPT_CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f]/
const NAME_CONTROL_RE = /[\x00-\x1f\x7f]/

export function isValidTime(v: unknown): v is string {
  return typeof v === 'string' && TIME_RE.test(v)
}

/** True if the runtime knows this IANA zone (Node ships full ICU). */
export function isValidTimeZone(v: unknown): v is string {
  if (typeof v !== 'string' || !v || v.length > 64) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: v })
    return true
  } catch {
    return false
  }
}

function isValidName(v: unknown): v is string {
  return typeof v === 'string' && v.trim() === v && v.length >= 1 && v.length <= MAX_SCHEDULE_NAME_CHARS && !NAME_CONTROL_RE.test(v)
}

/** A non-empty list of distinct weekdays, returned in Monday-first order; null if invalid. */
export function normalizeDays(v: unknown): Weekday[] | null {
  if (!Array.isArray(v) || v.length === 0) return null
  if (!v.every((d) => (WEEKDAYS as readonly string[]).includes(d))) return null
  if (new Set(v).size !== v.length) return null
  return WEEKDAYS.filter((d) => v.includes(d))
}

function promptProblem(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return 'prompt is required'
  if (v.length > MAX_SCHEDULE_PROMPT_CHARS) return `prompt may be at most ${MAX_SCHEDULE_PROMPT_CHARS} characters`
  if (PROMPT_CONTROL_RE.test(v)) return 'prompt may not contain control characters'
  return null
}

function directoryProblem(v: unknown): string | null {
  if (typeof v !== 'string' || !path.isAbsolute(v)) return 'workingDirectory must be an absolute path'
  try {
    if (fs.statSync(v).isDirectory()) return null
  } catch {
    // missing
  }
  return `${v} is not an existing directory`
}

export function validateSchedulesFile(raw: unknown): ValidationResult<SchedulesFile> {
  const errors: string[] = []
  const warnings: string[] = []
  const v = raw as Partial<SchedulesFile> | null
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, errors: ['must be an object'], warnings }
  if (v.version !== 1) errors.push('version must be 1')
  if (!Array.isArray(v.schedules)) return { ok: false, errors: [...errors, 'schedules must be an array'], warnings }

  const knownAgentIds = new Set(listAgents().map((a) => a.id))
  const ids = new Set<string>()
  const names = new Set<string>()
  v.schedules.forEach((t, i) => {
    const where = `schedules[${i}]${t && typeof t === 'object' && typeof t.name === 'string' ? ` (${t.name})` : ''}`
    if (!t || typeof t !== 'object') {
      errors.push(`${where}: must be an object`)
      return
    }
    if (!isUuid(t.id)) errors.push(`${where}.id: must be a uuid`)
    else if (ids.has(t.id)) errors.push(`${where}.id: duplicate id ${t.id}`)
    else ids.add(t.id)
    if (!isValidName(t.name)) errors.push(`${where}.name: must be 1-${MAX_SCHEDULE_NAME_CHARS} characters, no control characters or outer spaces`)
    else if (names.has(t.name)) errors.push(`${where}.name: duplicate name ${t.name}`)
    else names.add(t.name)
    if (!isUuid(t.agentId)) errors.push(`${where}.agentId: must be a uuid`)
    else if (!knownAgentIds.has(t.agentId)) warnings.push(`${where}.agentId: ${UNKNOWN_AGENT} ${t.agentId}`)
    if (!isValidTime(t.time)) errors.push(`${where}.time: must be HH:MM (24 h)`)
    if (!normalizeDays(t.days)) errors.push(`${where}.days: must be a non-empty list of distinct ${WEEKDAYS.join('/')}`)
    if (!isValidTimeZone(t.timeZone)) errors.push(`${where}.timeZone: unknown time zone`)
    const p = promptProblem(t.prompt)
    if (p) errors.push(`${where}.${p}`)
    if (t.workingDirectory !== undefined && (typeof t.workingDirectory !== 'string' || !path.isAbsolute(t.workingDirectory))) {
      errors.push(`${where}.workingDirectory: must be an absolute path`)
    }
    if (typeof t.enabled !== 'boolean') errors.push(`${where}.enabled: must be true or false`)
    if (typeof t.createdAt !== 'string' || typeof t.updatedAt !== 'string') errors.push(`${where}: createdAt and updatedAt are required`)
  })
  return errors.length ? { ok: false, errors, warnings } : { ok: true, value: v as SchedulesFile, errors, warnings }
}

function store() {
  return storeFor<SchedulesFile>({
    file: getConfig().schedulesFile,
    empty: () => ({ version: 1, schedules: [] }),
    validate: validateSchedulesFile,
    keyOrder: KEY_ORDER,
    backupsDir: getConfig().backupsDir,
  })
}

/** Unknown-agent warnings are recomputed on every call, since agents.json changes independently. */
export function schedulesHealth(): DefinitionsHealth {
  const { ok: healthy, errors, warnings } = store().health()
  const known = new Set(listAgents().map((a) => a.id))
  const live = healthy
    ? listSchedules()
        .filter((t) => !known.has(t.agentId))
        .map((t) => `schedule ${t.name}: ${UNKNOWN_AGENT} ${t.agentId}`)
    : []
  return { ok: healthy, errors, warnings: [...warnings.filter((w) => !w.includes(UNKNOWN_AGENT)), ...live] }
}

export function listSchedules(): ScheduledTask[] {
  return store().get().schedules
}

function findTask(tasks: ScheduledTask[], idOrName: string): ScheduledTask | undefined {
  const field = isUuid(idOrName) ? 'id' : 'name'
  return tasks.find((t) => t[field] === idOrName)
}

export function getSchedule(idOrName: string): ScheduledTask | undefined {
  return findTask(listSchedules(), idOrName)
}

export function schedulesForAgent(agentId: string): ScheduledTask[] {
  return listSchedules().filter((t) => t.agentId === agentId)
}

/** Run a mutation; the callback returns an error result to abort without writing. */
async function mutate<T>(fn: (draft: SchedulesFile) => ServiceResult<T>): Promise<ServiceResult<T>> {
  class Abort extends Error {
    constructor(public result: ServiceResult<T>) {
      super('abort')
    }
  }
  let result: ServiceResult<T> | null = null
  try {
    await store().update((draft) => {
      const r = fn(draft)
      if (r.status >= 400) throw new Abort(r)
      result = r
    })
    return result!
  } catch (err) {
    if (err instanceof Abort) return err.result
    return storeErrorResult(err)
  }
}

type Fields = Omit<UpdateScheduledTaskInput, 'workingDirectory'> & { workingDirectory?: string | null }

/**
 * Check the fields present in `input` (create checks required ones first).
 * Returns the normalized days and resolved agent id, or an error result.
 */
function checkFields(input: Fields): { days?: Weekday[]; agentId?: string } | ServiceResult<never> {
  const out: { days?: Weekday[]; agentId?: string } = {}
  if (input.name !== undefined && !isValidName(input.name)) {
    return invalidField('name', `name must be 1-${MAX_SCHEDULE_NAME_CHARS} characters, with no control characters or leading/trailing spaces`)
  }
  if (input.agentId !== undefined) {
    const agent = typeof input.agentId === 'string' ? getAgent(input.agentId) : undefined
    if (!agent) return invalidField('agentId', `unknown agent ${String(input.agentId)}`)
    out.agentId = agent.id
  }
  if (input.time !== undefined && !isValidTime(input.time)) return invalidField('time', 'time must be HH:MM (24 h), e.g. 09:00')
  if (input.days !== undefined) {
    const days = normalizeDays(input.days)
    if (!days) return invalidField('days', `days must be one or more of ${WEEKDAYS.join(', ')}, without repeats`)
    out.days = days
  }
  if (input.timeZone !== undefined && !isValidTimeZone(input.timeZone)) {
    return invalidField('timeZone', `unknown time zone ${String(input.timeZone)}`)
  }
  if (input.prompt !== undefined) {
    const p = promptProblem(input.prompt)
    if (p) return invalidField('prompt', p)
  }
  if (input.workingDirectory != null && input.workingDirectory !== '') {
    const d = directoryProblem(input.workingDirectory)
    if (d) return invalidField('workingDirectory', d)
  }
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') return invalidField('enabled', 'enabled must be true or false')
  return out
}

const isError = (r: unknown): r is ServiceResult<never> => !!r && typeof r === 'object' && 'status' in r

export async function createSchedule(input: CreateScheduledTaskInput): Promise<ServiceResult<ScheduledTask>> {
  if (!input || typeof input !== 'object') return missingField('name')
  for (const f of ['name', 'agentId', 'time', 'days', 'timeZone', 'prompt'] as const) {
    if (input[f] === undefined || input[f] === null || input[f] === '') return missingField(f)
  }
  const checked = checkFields(input)
  if (isError(checked)) return checked
  const now = nowIso()
  const task: ScheduledTask = {
    id: crypto.randomUUID(),
    name: input.name,
    agentId: checked.agentId!,
    time: input.time,
    days: checked.days!,
    timeZone: input.timeZone,
    prompt: input.prompt,
    enabled: input.enabled ?? true,
    createdAt: now,
    updatedAt: now,
  }
  if (input.workingDirectory) task.workingDirectory = input.workingDirectory
  return mutate((draft) => {
    if (draft.schedules.some((t) => t.name === task.name)) return nameTaken(task.name)
    draft.schedules.push(task)
    return ok(task, 201)
  })
}

const UPDATABLE = ['name', 'agentId', 'time', 'days', 'timeZone', 'prompt', 'workingDirectory', 'enabled']

export async function updateSchedule(idOrName: string, patch: UpdateScheduledTaskInput): Promise<ServiceResult<ScheduledTask>> {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return invalidField('body', 'expected an object')
  const unknown = Object.keys(patch).filter((k) => !UPDATABLE.includes(k))
  if (unknown.length) return invalidField(unknown[0], `${unknown[0]} can't be changed`)
  for (const f of ['name', 'agentId', 'time', 'days', 'timeZone', 'prompt', 'enabled'] as const) {
    if (patch[f] === null) return invalidField(f, `${f} can't be cleared`)
  }
  const checked = checkFields(patch)
  if (isError(checked)) return checked
  return mutate((draft) => {
    const t = findTask(draft.schedules, idOrName)
    if (!t) return notFound('Scheduled task', idOrName)
    if (patch.name !== undefined && draft.schedules.some((x) => x.name === patch.name && x.id !== t.id)) return nameTaken(patch.name)
    if (patch.name !== undefined) t.name = patch.name
    if (checked.agentId) t.agentId = checked.agentId
    if (patch.time !== undefined) t.time = patch.time
    if (checked.days) t.days = checked.days
    if (patch.timeZone !== undefined) t.timeZone = patch.timeZone
    if (patch.prompt !== undefined) t.prompt = patch.prompt
    if (patch.workingDirectory === null || patch.workingDirectory === '') delete t.workingDirectory
    else if (patch.workingDirectory !== undefined) t.workingDirectory = patch.workingDirectory
    if (patch.enabled !== undefined) t.enabled = patch.enabled
    t.updatedAt = nowIso()
    return ok({ ...t })
  })
}

export async function deleteSchedule(idOrName: string): Promise<ServiceResult<{ deleted: string }>> {
  return mutate((draft) => {
    const t = findTask(draft.schedules, idOrName)
    if (!t) return notFound('Scheduled task', idOrName)
    draft.schedules = draft.schedules.filter((x) => x.id !== t.id)
    return ok({ deleted: t.id })
  })
}

/** Delete every task of an agent, in one write. Returns how many were deleted. */
export async function removeSchedulesForAgent(agentId: string): Promise<ServiceResult<{ schedules: number }>> {
  // An invalid file can't be trusted to say "no task references this agent".
  if (!store().health().ok) return mutate(() => ok({ schedules: 0 }))
  if (!listSchedules().some((t) => t.agentId === agentId)) return ok({ schedules: 0 })
  return mutate((draft) => {
    const before = draft.schedules.length
    draft.schedules = draft.schedules.filter((t) => t.agentId !== agentId)
    return ok({ schedules: before - draft.schedules.length })
  })
}
