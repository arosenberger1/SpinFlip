/** Member roles: validation, one-request saves, roles following membership. */
import { describe, it, expect, beforeEach } from 'vitest'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { createAgent, deleteAgent, updateAgent, setAwakeCheckForTests } from '@lib/agents'
import { addMember, createTeam, getTeam, removeMember, roleForAgent, roleProblem, teamsHealth, updateTeam } from '@lib/teams'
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

const roles = (team: string) => getTeam(team)!.team.roles

describe('roleProblem', () => {
  it('accepts a short one-line label and refuses the rest', () => {
    expect(roleProblem('Backend')).toBeNull()
    expect(roleProblem('x'.repeat(32))).toBeNull()
    expect(roleProblem('x'.repeat(33))).toMatch(/at most 32/)
    expect(roleProblem('two\nlines')).toMatch(/one line/)
    expect(roleProblem('bell\u0007')).toMatch(/control/)
    expect(roleProblem(' padded')).toMatch(/spaces/)
    expect(roleProblem('')).toMatch(/empty/)
    expect(roleProblem(7)).toMatch(/string/)
  })
})

describe('team roles', () => {
  it('saves members, lead and roles in one request; names or ids as keys; empty labels dropped', async () => {
    const a = await agent('alice')
    const b = await agent('bob')
    await createTeam({ name: 'dev' })
    const r = await updateTeam('dev', { agentIds: ['alice', 'bob'], leadAgentId: 'alice', roles: { alice: ' Backend ', [b.id]: '' } })
    expect(r.status, JSON.stringify(r.data)).toBe(200)
    expect(getTeam('dev')!.team).toMatchObject({ agentIds: [a.id, b.id], leadAgentId: a.id, roles: { [a.id]: 'Backend' } })
    expect(roleForAgent(a.id)).toBe('Backend')
    expect(roleForAgent(b.id)).toBeUndefined()
    // roles replace the stored map; null clears it
    await updateTeam('dev', { roles: { bob: 'Reviewer' } })
    expect(roles('dev')).toEqual({ [b.id]: 'Reviewer' })
    await updateTeam('dev', { roles: null })
    expect(roles('dev')).toBeUndefined()
  })

  it('refuses an invalid role or a non-member key, leaving teams.json unchanged', async () => {
    await agent('alice')
    await agent('bob')
    const t = (await createTeam({ name: 'dev', agentIds: ['alice'], roles: { alice: 'Backend' } })).data as Team
    const before = fs.readFileSync(getConfig().teamsFile, 'utf8')
    for (const bad of [{ alice: 'x'.repeat(33) }, { alice: 'a\nb' }, { alice: 'tab\there' }, { bob: 'Reviewer' }, { nobody: 'x' }, ['x']]) {
      const r = await updateTeam(t.id, { roles: bad as unknown as Record<string, string> })
      expect(r.status, JSON.stringify(bad)).toBeGreaterThanOrEqual(400)
    }
    expect((await createTeam({ name: 'ops', agentIds: [], roles: { bob: 'x' } })).status).toBe(400)
    expect(fs.readFileSync(getConfig().teamsFile, 'utf8')).toBe(before)
  })

  it('a role leaves with its member: removed, dropped from the list, moved or deleted; a rename keeps it', async () => {
    const a = await agent('alice')
    await agent('bob')
    const c = await agent('carol')
    await createTeam({ name: 'dev', agentIds: ['alice', 'bob', 'carol'], roles: { alice: 'Backend', bob: 'Reviewer', carol: 'Tester' } })

    await updateAgent('alice', { name: 'alicia' })
    expect(roles('dev')![a.id]).toBe('Backend')

    await removeMember('dev', 'bob')
    expect(roles('dev')).toEqual({ [a.id]: 'Backend', [c.id]: 'Tester' })

    await createTeam({ name: 'ops' })
    expect((await addMember('ops', 'carol', { move: true })).status).toBe(200)
    expect(roles('dev')).toEqual({ [a.id]: 'Backend' })
    expect(roles('ops')).toBeUndefined()

    await addMember('dev', 'bob')
    await updateTeam('dev', { roles: { bob: 'Reviewer', alicia: 'Backend' } })
    await updateTeam('dev', { agentIds: ['alicia'] })
    expect(roles('dev')).toEqual({ [a.id]: 'Backend' })

    expect((await deleteAgent('alicia')).status).toBe(200)
    expect(roles('dev')).toBeUndefined()
  })

  it('a hand-edited role that is invalid or for a non-member makes the file invalid', async () => {
    const a = await agent('alice')
    fs.writeFileSync(
      getConfig().teamsFile,
      JSON.stringify({
        version: 1,
        teams: [
          { id: crypto.randomUUID(), name: 'dev', agentIds: [a.id], roles: { [a.id]: 'a\nb', [crypto.randomUUID()]: 'Ghost' }, createdAt: 't', updatedAt: 't' },
        ],
      }),
    )
    const h = teamsHealth()
    expect(h.ok).toBe(false)
    expect(h.errors.join()).toMatch(/one line/)
    expect(h.errors.join()).toMatch(/is not a member/)
  })
})
