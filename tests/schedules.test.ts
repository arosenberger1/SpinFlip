import { describe, it, expect, beforeEach, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import { createAgent, deleteAgent, setAwakeCheckForTests, updateAgent } from '@lib/agents'
import {
  createSchedule,
  deleteSchedule,
  getSchedule,
  listSchedules,
  removeSchedulesForAgent,
  schedulesForAgent,
  schedulesHealth,
  updateSchedule,
} from '@lib/schedules'
import { getConfig } from '@lib/config'
import { resetDefinitionStoresForTests } from '@lib/definitions'
import { MAX_SCHEDULE_PROMPT_CHARS } from '@shared/constants'
import type { Agent, CreateScheduledTaskInput, ScheduledTask } from '@shared/types'

let workDir: string

beforeEach(() => {
  resetDefinitionStoresForTests()
  for (const f of [getConfig().agentsFile, getConfig().teamsFile, getConfig().schedulesFile]) fs.rmSync(f, { force: true })
  workDir = fs.mkdtempSync(path.join(getConfig().home, 'work-'))
  setAwakeCheckForTests(async () => false)
})

async function agent(name: string): Promise<Agent> {
  const r = await createAgent({ name, provider: 'claude', workingDirectory: workDir })
  expect(r.status).toBe(201)
  return r.data as Agent
}

const base = (extra: Partial<CreateScheduledTaskInput> = {}): CreateScheduledTaskInput => ({
  name: 'daily standup',
  agentId: 'alice',
  time: '09:00',
  days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
  timeZone: 'America/Chicago',
  prompt: "Summarize yesterday's commits and post to the team.\nKeep it short.",
  ...extra,
})

async function task(extra: Partial<CreateScheduledTaskInput> = {}): Promise<ScheduledTask> {
  const r = await createSchedule(base(extra))
  expect(r.status, JSON.stringify(r.data)).toBe(201)
  return r.data as ScheduledTask
}

const field = (r: { data?: unknown }) => (r.data as { field?: string }).field

describe('scheduled tasks repository', () => {
  it('creates, reads, updates and deletes a task; the agent is stored by id', async () => {
    const a = await agent('alice')
    const t = await task({ days: ['fri', 'mon', 'wed'], workingDirectory: workDir })
    expect(t.agentId).toBe(a.id)
    expect(t.days).toEqual(['mon', 'wed', 'fri']) // stored Monday first
    expect(t.enabled).toBe(true)
    expect(t.workingDirectory).toBe(workDir)
    expect(getSchedule('daily standup')?.id).toBe(t.id)
    expect(getSchedule(t.id)?.name).toBe('daily standup')

    const u = await updateSchedule(t.id, { name: 'standup', time: '17:30', enabled: false, workingDirectory: null, days: ['sun'] })
    expect(u.status, JSON.stringify(u.data)).toBe(200)
    const after = getSchedule('standup')!
    expect(after).toMatchObject({ time: '17:30', enabled: false, days: ['sun'] })
    expect(after.workingDirectory).toBeUndefined()
    expect(after.updatedAt >= t.updatedAt).toBe(true)

    expect((await deleteSchedule('standup')).status).toBe(200)
    expect(listSchedules()).toEqual([])
    expect((await deleteSchedule('standup')).status).toBe(404)
  })

  it('keeps the task when the agent is renamed', async () => {
    const a = await agent('alice')
    const t = await task()
    expect((await updateAgent('alice', { name: 'alicia' })).status).toBe(200)
    expect(getSchedule(t.id)?.agentId).toBe(a.id)
    expect(schedulesForAgent(a.id)).toHaveLength(1)
  })

  it('rejects bad fields with the field name', async () => {
    await agent('alice')
    const cases: [Partial<CreateScheduledTaskInput>, string][] = [
      [{ time: '9:00' }, 'time'],
      [{ time: '24:00' }, 'time'],
      [{ time: '12:60' }, 'time'],
      [{ days: [] }, 'days'],
      [{ days: ['mon', 'mon'] }, 'days'],
      [{ days: ['monday' as never] }, 'days'],
      [{ timeZone: 'Mars/Olympus_Mons' }, 'timeZone'],
      [{ agentId: 'nobody' }, 'agentId'],
      [{ workingDirectory: 'relative/dir' }, 'workingDirectory'],
      [{ workingDirectory: path.join(workDir, 'missing') }, 'workingDirectory'],
      [{ prompt: '   ' }, 'prompt'],
      [{ prompt: 'x'.repeat(MAX_SCHEDULE_PROMPT_CHARS + 1) }, 'prompt'],
      [{ prompt: 'run \x1b[31m this' }, 'prompt'],
      [{ name: ' padded' }, 'name'],
      [{ name: 'x'.repeat(65) }, 'name'],
      [{ name: 'tab\there' }, 'name'],
    ]
    for (const [extra, f] of cases) {
      const r = await createSchedule(base(extra))
      expect(r.status, `${JSON.stringify(extra).slice(0, 60)} → ${JSON.stringify(r.data)}`).toBe(400)
      expect(field(r)).toBe(f)
    }
    for (const f of ['name', 'agentId', 'time', 'days', 'timeZone', 'prompt'] as const) {
      const r = await createSchedule(base({ [f]: undefined }))
      expect(r.status).toBe(400)
      expect(field(r)).toBe(f)
    }
    expect(listSchedules()).toEqual([])
  })

  it('accepts multi-line prompts, half-hour zones and every weekday', async () => {
    await agent('alice')
    const t = await task({ timeZone: 'Asia/Kolkata', time: '00:00', prompt: 'line one\n\tline two' })
    expect(t.timeZone).toBe('Asia/Kolkata')
    expect(t.prompt).toBe('line one\n\tline two')
  })

  it('rejects a duplicate name, on create and on rename', async () => {
    await agent('alice')
    await task()
    expect((await createSchedule(base())).status).toBe(409)
    const other = await task({ name: 'weekly review', days: ['fri'] })
    const r = await updateSchedule(other.id, { name: 'daily standup' })
    expect(r.status).toBe(409)
  })

  it('validates updates: unknown fields, clearing required ones, bad values, unknown task', async () => {
    await agent('alice')
    const t = await task()
    expect(field(await updateSchedule(t.id, { id: 'x' } as never))).toBe('id')
    expect(field(await updateSchedule(t.id, { time: null } as never))).toBe('time')
    expect(field(await updateSchedule(t.id, { enabled: 'yes' } as never))).toBe('enabled')
    expect(field(await updateSchedule(t.id, { days: [] }))).toBe('days')
    expect((await updateSchedule('nope', { enabled: false })).status).toBe(404)
    expect(getSchedule(t.id)).toEqual(t)
  })

  it('deleting an agent deletes its tasks and reports how many', async () => {
    const a = await agent('alice')
    const b = await agent('bob')
    await task()
    await task({ name: 'weekly', days: ['fri'] })
    await task({ name: 'bob task', agentId: 'bob' })
    const r = await deleteAgent('alice')
    expect(r.status).toBe(200)
    expect(r.data).toEqual({ deleted: a.id, schedules: 2, checkpoints: 0 })
    expect(listSchedules().map((t) => t.agentId)).toEqual([b.id])
    expect((await deleteAgent('bob')).data).toEqual({ deleted: b.id, schedules: 1, checkpoints: 0 })
    expect((await removeSchedulesForAgent(a.id)).data).toEqual({ schedules: 0 })
  })

  it('refuses to delete an agent while schedules.json is invalid, leaving every file as it was', async () => {
    await agent('alice')
    await task()
    fs.writeFileSync(getConfig().schedulesFile, '{ not json')
    const agentsBefore = fs.readFileSync(getConfig().agentsFile, 'utf8')
    const r = await deleteAgent('alice')
    expect(r.status).toBe(409)
    expect(fs.readFileSync(getConfig().agentsFile, 'utf8')).toBe(agentsBefore)
    expect(fs.readFileSync(getConfig().schedulesFile, 'utf8')).toBe('{ not json')
    expect(schedulesHealth().ok).toBe(false)
  })

  it('writes crash-safely: a write that dies before the rename leaves the old file and no temp file', async () => {
    await agent('alice')
    await task()
    const file = getConfig().schedulesFile
    const before = fs.readFileSync(file, 'utf8')
    const leftovers = () => fs.readdirSync(path.dirname(file)).filter((f) => f.includes('schedules.json') && f !== 'schedules.json')
    // A rejected write (duplicate name) never touches the file.
    expect((await createSchedule(base())).status).toBe(409)
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
    // The process "crashes" at the rename: the temp file is written but never replaces the old one.
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('simulated crash')
    })
    try {
      await expect(createSchedule(base({ name: 'second' }))).rejects.toThrow('simulated crash')
    } finally {
      rename.mockRestore()
    }
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
    expect(leftovers()).toEqual([])
    resetDefinitionStoresForTests()
    expect(listSchedules().map((t) => t.name)).toEqual(['daily standup'])
    // The next write succeeds and leaves only the new file.
    await task({ name: 'second' })
    expect(leftovers()).toEqual([])
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).schedules).toHaveLength(2)
  })

  it('reports a hand-edited task whose agent is gone as a warning', async () => {
    const a = await agent('alice')
    const t = await task()
    const file = JSON.parse(fs.readFileSync(getConfig().schedulesFile, 'utf8'))
    file.schedules[0].agentId = '00000000-0000-4000-8000-000000000000'
    fs.writeFileSync(getConfig().schedulesFile, JSON.stringify(file))
    const h = schedulesHealth()
    expect(h.ok).toBe(true)
    expect(h.warnings).toEqual([`schedule ${t.name}: unknown agent id 00000000-0000-4000-8000-000000000000`])
    expect(schedulesForAgent(a.id)).toEqual([])
  })
})
