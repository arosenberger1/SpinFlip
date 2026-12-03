import { describe, it, expect, beforeEach } from 'vitest'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { createAgent, deleteAgent, setAwakeCheckForTests } from '@lib/agents'
import { createTeam, getTeam, listTeams, updateTeam, deleteTeam, addMember, removeMember, removeAgentEverywhere, teamForAgent, teamsHealth } from '@lib/teams'
import { getConfig } from '@lib/config'
import { resetDefinitionStoresForTests } from '@lib/definitions'
import type { Agent, Team } from '@shared/types'

let workDir: string

beforeEach(() => {
  resetDefinitionStoresForTests()
  fs.rmSync(getConfig().agentsFile, { force: true })
  fs.rmSync(getConfig().teamsFile, { force: true })
  workDir = fs.mkdtempSync(path.join(getConfig().home, 'work-'))
  setAwakeCheckForTests(async () => false)
})

async function agent(name: string): Promise<Agent> {
  const r = await createAgent({ name, provider: 'claude', workingDirectory: workDir })
  expect(r.status).toBe(201)
  return r.data as Agent
}

async function team(name: string, agentIds: string[] = [], extra: Record<string, unknown> = {}): Promise<Team> {
  const r = await createTeam({ name, agentIds, ...extra })
  expect(r.status, JSON.stringify(r.data)).toBe(201)
  return r.data as Team
}

describe('teams repository', () => {
  it('creates, reads with resolved members, updates and deletes', async () => {
    const a = await agent('alice')
    const t = await team('dev', ['alice'], { description: 'the devs', leadAgentId: 'alice' })
    expect(t.agentIds).toEqual([a.id])
    expect(t.leadAgentId).toBe(a.id)
    const view = getTeam('dev')!
    expect(view.members.map((m) => m.name)).toEqual(['alice'])
    expect(getTeam(t.id)?.team.name).toBe('dev')
    expect((await updateTeam('dev', { name: 'core', description: null })).status).toBe(200)
    expect(getTeam('core')?.team.description).toBeUndefined()
    expect((await deleteTeam('core')).status).toBe(200)
    expect(listTeams()).toEqual([])
  })

  it('enforces the 8-member limit', async () => {
    const agents = []
    for (let i = 0; i < 9; i++) agents.push(await agent(`a${i}`))
    expect((await createTeam({ name: 'big', agentIds: agents.map((a) => a.id) })).status).toBe(409)
    const t = await team(
      'dev',
      agents.slice(0, 8).map((a) => a.id),
    )
    const r = await addMember(t.id, agents[8].id)
    expect(r.status).toBe(409)
    expect((r.data as { error: string }).error).toBe('team_full')
    expect(getTeam('dev')!.team.agentIds).toHaveLength(8)
  })

  it('lead rules: must be a member; removing the lead clears it', async () => {
    const a = await agent('alice')
    const b = await agent('bob')
    expect((await createTeam({ name: 'x', agentIds: [a.id], leadAgentId: b.id })).status).toBe(400)
    await team('dev', [a.id, b.id], { leadAgentId: a.id })
    expect((await updateTeam('dev', { leadAgentId: 'carol' })).status).toBe(404)
    expect((await updateTeam('dev', { leadAgentId: b.id })).status).toBe(200)
    await removeMember('dev', 'bob')
    expect(getTeam('dev')!.team.leadAgentId).toBeUndefined()
    expect((await updateTeam('dev', { leadAgentId: 'bob' })).status).toBe(400)
  })

  it('an agent is in one team; adding is idempotent; unknown agents are refused', async () => {
    const a = await agent('alice')
    await team('dev')
    await team('ops')
    await addMember('dev', 'alice')
    expect((await addMember('dev', 'alice')).status).toBe(200)
    expect(getTeam('dev')!.team.agentIds).toEqual([a.id])
    expect(teamForAgent(a.id)?.name).toBe('dev')
    expect((await addMember('dev', 'nobody')).status).toBe(404)
    expect((await addMember('nope', 'alice')).status).toBe(404)
  })

  it('adding an agent from another team needs move; a move clears it as lead of the old team', async () => {
    const a = await agent('alice')
    const b = await agent('bob')
    await team('dev', [a.id, b.id], { leadAgentId: a.id })
    await team('ops')
    const refused = await addMember('ops', 'alice')
    expect(refused.status).toBe(409)
    expect(refused.data).toMatchObject({ error: 'agent_in_other_team', details: { moves: [{ agent: 'alice', fromTeam: 'dev' }] } })
    expect(teamForAgent(a.id)?.name).toBe('dev')

    expect((await addMember('ops', 'alice', { move: true })).status).toBe(200)
    expect(teamForAgent(a.id)?.name).toBe('ops')
    expect(getTeam('dev')!.team.agentIds).toEqual([b.id])
    expect(getTeam('dev')!.team.leadAgentId).toBeUndefined()
  })

  it('creating or editing a team lists every agent that would move, and move moves them all in one write', async () => {
    const a = await agent('alice')
    const b = await agent('bob')
    const c = await agent('carol')
    await team('alpha', [a.id])
    await team('beta', [b.id], { leadAgentId: b.id })
    const refused = await createTeam({ name: 'gamma', agentIds: [a.id, b.id, c.id] })
    expect(refused.status).toBe(409)
    expect((refused.data as { details: unknown }).details).toEqual({
      moves: [
        { agent: 'alice', fromTeam: 'alpha' },
        { agent: 'bob', fromTeam: 'beta' },
      ],
    })
    expect(getTeam('gamma')).toBeUndefined()

    const created = await createTeam({ name: 'gamma', agentIds: [a.id, b.id, c.id], leadAgentId: b.id, move: true })
    expect(created.status).toBe(201)
    expect(getTeam('alpha')!.team.agentIds).toEqual([])
    expect(getTeam('beta')!.team).toMatchObject({ agentIds: [] })
    expect(getTeam('beta')!.team.leadAgentId).toBeUndefined()
    expect(teamsHealth().ok).toBe(true)

    // The same through an edit: the whole member list in one request.
    await team('delta')
    expect((await updateTeam('delta', { agentIds: [a.id] })).status).toBe(409)
    const moved = await updateTeam('delta', { agentIds: [a.id], leadAgentId: a.id, move: true })
    expect(moved.status).toBe(200)
    expect(getTeam('gamma')!.team.agentIds).toEqual([b.id, c.id])
    expect(getTeam('delta')!.team).toMatchObject({ agentIds: [a.id], leadAgentId: a.id })
  })

  it('an edit that fails validation changes nothing', async () => {
    const a = await agent('alice')
    const b = await agent('bob')
    await team('alpha', [a.id])
    await team('beta', [b.id])
    const before = fs.readFileSync(getConfig().teamsFile, 'utf8')
    // bob would move, but the lead isn't in the new member list: nothing is written.
    const r = await updateTeam('alpha', { name: 'renamed', agentIds: [a.id, b.id], leadAgentId: crypto.randomUUID(), move: true })
    expect(r.status).toBe(404)
    const r2 = await updateTeam('alpha', { agentIds: [b.id], leadAgentId: a.id, move: true })
    expect(r2.status).toBe(400)
    expect(fs.readFileSync(getConfig().teamsFile, 'utf8')).toBe(before)
    expect(teamForAgent(b.id)?.name).toBe('beta')
  })

  it('an edit that drops the lead from the members clears the lead', async () => {
    const a = await agent('alice')
    const b = await agent('bob')
    await team('dev', [a.id, b.id], { leadAgentId: a.id })
    expect((await updateTeam('dev', { agentIds: [b.id] })).status).toBe(200)
    expect(getTeam('dev')!.team.leadAgentId).toBeUndefined()
  })

  it('removeAgentEverywhere strips membership and lead', async () => {
    const a = await agent('alice')
    const b = await agent('bob')
    await team('dev', [a.id, b.id], { leadAgentId: a.id })
    const r = await removeAgentEverywhere(a.id)
    expect(r.data).toEqual({ teams: 1 })
    expect(getTeam('dev')!.team).toMatchObject({ agentIds: [b.id] })
    expect(getTeam('dev')!.team.leadAgentId).toBeUndefined()
  })

  it('deleting an agent removes it from teams and clears it as lead', async () => {
    const a = await agent('alice')
    await team('dev', [a.id], { leadAgentId: a.id })
    expect((await deleteAgent('alice')).status).toBe(200)
    expect(getTeam('dev')!.team.agentIds).toEqual([])
    expect(getTeam('dev')!.team.leadAgentId).toBeUndefined()
  })

  it('rejects bad names and duplicates', async () => {
    expect((await createTeam({ name: 'Bad Team' })).status).toBe(400)
    await team('dev')
    expect((await createTeam({ name: 'dev' })).status).toBe(409)
    await team('ops')
    expect((await updateTeam('ops', { name: 'dev' })).status).toBe(409)
  })
})

describe('hand-edited teams.json', () => {
  it('keys from development builds load, and are dropped when the team is saved', async () => {
    const a = await agent('alice')
    const b = await agent('bob')
    const id = crypto.randomUUID()
    const legacy = { roleIds: { [a.id]: 'lead' }, memory: false, contextThreshold: { enabled: true, thresholdPct: 50, action: 'restart' } }
    fs.writeFileSync(
      getConfig().teamsFile,
      JSON.stringify({ version: 1, teams: [{ id, name: 'dev', agentIds: [a.id], createdAt: 't', updatedAt: 't', ...legacy }] }),
    )
    expect(teamsHealth().ok).toBe(true)
    expect((await addMember('dev', 'bob')).status).toBe(200)
    expect((await removeMember('dev', 'alice')).status).toBe(200)
    const saved = JSON.parse(fs.readFileSync(getConfig().teamsFile, 'utf8')).teams[0]
    expect(saved.agentIds).toEqual([b.id])
    for (const key of Object.keys(legacy)) expect(saved).not.toHaveProperty(key)
  })

  it('an unknown member id is a warning; the file still loads', async () => {
    const a = await agent('alice')
    const ghost = crypto.randomUUID()
    fs.writeFileSync(
      getConfig().teamsFile,
      JSON.stringify({
        version: 1,
        teams: [{ id: crypto.randomUUID(), name: 'dev', agentIds: [a.id, ghost], createdAt: 't', updatedAt: 't' }],
      }),
    )
    const h = teamsHealth()
    expect(h.ok).toBe(true)
    expect(h.warnings.join()).toContain(ghost)
    const view = getTeam('dev')!
    expect(view.members.map((m) => m.name)).toEqual(['alice'])
    expect(view.unknownMemberIds).toEqual([ghost])
    // the dangling id can be removed explicitly
    expect((await removeMember('dev', ghost)).status).toBe(200)
    expect(teamsHealth().warnings).toEqual([])
  })

  it('too many members or a non-member lead makes the file invalid', () => {
    const ids = Array.from({ length: 9 }, () => crypto.randomUUID())
    fs.writeFileSync(
      getConfig().teamsFile,
      JSON.stringify({
        version: 1,
        teams: [{ id: crypto.randomUUID(), name: 'dev', agentIds: ids, leadAgentId: crypto.randomUUID(), createdAt: 't', updatedAt: 't' }],
      }),
    )
    const h = teamsHealth()
    expect(h.ok).toBe(false)
    expect(h.errors.join()).toMatch(/at most 8/)
    expect(h.errors.join()).toMatch(/lead must be a member/)
  })

  it('an agent listed in two teams makes the file invalid', async () => {
    const a = await agent('alice')
    fs.writeFileSync(
      getConfig().teamsFile,
      JSON.stringify({
        version: 1,
        teams: [
          { id: crypto.randomUUID(), name: 'dev', agentIds: [a.id], createdAt: 't', updatedAt: 't' },
          { id: crypto.randomUUID(), name: 'ops', agentIds: [a.id], createdAt: 't', updatedAt: 't' },
        ],
      }),
    )
    const h = teamsHealth()
    expect(h.ok).toBe(false)
    expect(h.errors.join()).toContain(`${a.id} is already in team dev`)
    // Writes are refused until the file is fixed by hand.
    expect((await createTeam({ name: 'qa' })).status).toBeGreaterThanOrEqual(400)
  })

  it('an invalid teams.json blocks agent deletion instead of leaving dangling ids', async () => {
    await agent('alice')
    fs.writeFileSync(getConfig().teamsFile, '{ not json')
    const r = await deleteAgent('alice')
    expect(r.status).toBe(409)
  })
})
