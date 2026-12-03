import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { withServer, type HarnessContext } from './helpers/harness'
import { issueToken } from '@lib/tokens'
import type { AgentView, TeamView, WhoAmI } from '@shared/types'

const json = (body: unknown, method = 'POST'): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

async function setup(ctx: HarnessContext) {
  const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
  const mk = async (name: string) => {
    const r = await ctx.operatorFetch('/api/agents', json({ name, provider: 'claude', workingDirectory: dir }))
    expect(r.status).toBe(201)
    return (await r.json()) as AgentView
  }
  return { dir, mk }
}

describe('agent routes', () => {
  it('operator: create, list, get, patch, delete', async () => {
    await withServer(async (ctx) => {
      const { mk } = await setup(ctx)
      const a = await mk('alice')
      expect(a).toMatchObject({ name: 'alice', status: 'hibernated', unread: 0 })
      expect(a).not.toHaveProperty('teamId')
      const list = await (await ctx.operatorFetch('/api/agents')).json()
      expect(list.agents.map((x: AgentView) => x.name)).toEqual(['alice'])
      expect((await (await ctx.operatorFetch('/api/agents/alice')).json()).id).toBe(a.id)
      const p = await ctx.operatorFetch(`/api/agents/${a.id}`, json({ label: 'Alice' }, 'PATCH'))
      expect((await p.json()).label).toBe('Alice')
      expect((await ctx.operatorFetch('/api/agents/alice', { method: 'DELETE' })).status).toBe(200)
      expect((await ctx.operatorFetch('/api/agents/alice')).status).toBe(404)
    })
  })

  it('maps validation errors with field, and duplicates to 409', async () => {
    await withServer(async (ctx) => {
      const { mk, dir } = await setup(ctx)
      await mk('alice')
      const dup = await ctx.operatorFetch('/api/agents', json({ name: 'alice', provider: 'claude', workingDirectory: dir }))
      expect(dup.status).toBe(409)
      expect((await dup.json()).error.code).toBe('name_taken')
      const bad = await ctx.operatorFetch('/api/agents', json({ name: 'bob', provider: 'claude', workingDirectory: dir, cliArgs: 'a;b' }))
      expect(bad.status).toBe(400)
      expect((await bad.json()).error).toMatchObject({ code: 'invalid_field', field: 'cliArgs' })
      const notJson = await ctx.operatorFetch('/api/agents', { method: 'POST', body: '{nope' })
      expect(notJson.status).toBe(400)
    })
  })

  it('agent: may read one agent, may not list or change', async () => {
    await withServer(async (ctx) => {
      const { mk } = await setup(ctx)
      const a = await mk('alice')
      const t = ctx.liveAgentToken(a.id, a.name)
      expect((await ctx.agentFetch(t, '/api/agents/alice')).status).toBe(200)
      expect((await ctx.agentFetch(t, '/api/agents')).status).toBe(403)
      expect((await ctx.agentFetch(t, '/api/agents/alice', json({ label: 'x' }, 'PATCH'))).status).toBe(403)
    })
  })

  it('definitions_invalid maps to 409 with the errors', async () => {
    await withServer(async (ctx) => {
      const { dir } = await setup(ctx)
      await ctx.operatorFetch('/api/definitions/health') // create the files
      fs.writeFileSync(path.join(ctx.home, 'agents.json'), '{ broken')
      const r = await ctx.operatorFetch('/api/agents', json({ name: 'bob', provider: 'claude', workingDirectory: dir }))
      expect(r.status).toBe(409)
      const body = await r.json()
      expect(body.error.code).toBe('definitions_invalid')
      expect(body.error.details.errors.join()).toMatch(/not valid JSON/)
      const h = await (await ctx.operatorFetch('/api/definitions/health')).json()
      expect(h.agents.ok).toBe(false)
      expect(h.teams.ok).toBe(true)
    })
  })
})

describe('team routes', () => {
  it('operator: create, members, lead, get, delete', async () => {
    await withServer(async (ctx) => {
      const { mk } = await setup(ctx)
      const a = await mk('alice')
      await mk('bob')
      const c = await ctx.operatorFetch('/api/teams', json({ name: 'dev', agentIds: ['alice'] }))
      expect(c.status).toBe(201)
      const team = (await c.json()) as TeamView
      expect(team.members.map((m) => m.name)).toEqual(['alice'])
      expect((await ctx.operatorFetch('/api/teams/dev/members', json({ agentId: 'bob' }))).status).toBe(200)
      expect((await ctx.operatorFetch('/api/teams/dev/members', json({}))).status).toBe(400)
      const p = await ctx.operatorFetch('/api/teams/dev', json({ leadAgentId: 'alice' }, 'PATCH'))
      expect((await p.json()).leadAgentId).toBe(a.id)
      // One team per agent: another team must ask to move bob.
      await ctx.operatorFetch('/api/teams', json({ name: 'ops' }))
      const refused = await ctx.operatorFetch('/api/teams/ops/members', json({ agentId: 'bob' }))
      expect(refused.status).toBe(409)
      expect((await refused.json()).error).toMatchObject({ code: 'agent_in_other_team', details: { moves: [{ agent: 'bob', fromTeam: 'dev' }] } })
      const moved = await ctx.operatorFetch('/api/teams/ops', json({ agentIds: ['bob'], move: true }, 'PATCH'))
      expect(((await moved.json()) as TeamView).members.map((m) => m.name)).toEqual(['bob'])
      expect((await ctx.operatorFetch('/api/teams/dev/members', json({ agentId: 'bob', move: true }))).status).toBe(200)
      await ctx.operatorFetch('/api/teams/ops', { method: 'DELETE' })
      const r = await ctx.operatorFetch('/api/teams/dev/members/alice', { method: 'DELETE' })
      const after = (await r.json()) as TeamView
      expect(after.members.map((m) => m.name)).toEqual(['bob'])
      expect(after.leadAgentId).toBeUndefined()
      const list = await (await ctx.operatorFetch('/api/teams')).json()
      expect(list.teams).toHaveLength(1)
      expect((await (await ctx.operatorFetch('/api/agents/bob')).json()).teamId).toBe(team.id)
      expect((await ctx.operatorFetch(`/api/teams/${team.id}`, { method: 'DELETE' })).status).toBe(200)
      expect((await ctx.operatorFetch('/api/teams/dev')).status).toBe(404)
    })
  })

  it('agent: may read a team, may not create or change one', async () => {
    await withServer(async (ctx) => {
      const { mk } = await setup(ctx)
      const a = await mk('alice')
      await ctx.operatorFetch('/api/teams', json({ name: 'dev', agentIds: ['alice'] }))
      const t = ctx.liveAgentToken(a.id, a.name)
      const g = await ctx.agentFetch(t, '/api/teams/dev')
      expect(g.status).toBe(200)
      expect((await g.json()).members[0].status).toBe('online') // it holds a live token
      expect((await ctx.agentFetch(t, '/api/teams', json({ name: 'x' }))).status).toBe(403)
      expect((await ctx.agentFetch(t, '/api/teams/dev/members', json({ agentId: 'alice' }))).status).toBe(403)
    })
  })
})

describe('whoami', () => {
  it('reports the operator as human with every team, and an agent by name with its team', async () => {
    await withServer(async (ctx) => {
      const { mk } = await setup(ctx)
      const a = await mk('alice')
      await mk('bob')
      await ctx.operatorFetch('/api/teams', json({ name: 'dev', agentIds: ['alice'] }))
      await ctx.operatorFetch('/api/teams', json({ name: 'ops', agentIds: ['bob'] }))
      const op = (await (await ctx.operatorFetch('/api/whoami')).json()) as WhoAmI
      expect(op).toEqual({ kind: 'operator', name: 'human', teams: ['dev', 'ops'] })
      const t = ctx.liveAgentToken(a.id, a.name)
      const ag = (await (await ctx.agentFetch(t, '/api/whoami')).json()) as WhoAmI
      expect(ag).toEqual({ kind: 'agent', name: 'alice', team: 'dev' })
      expect((await ctx.anonFetch('/api/whoami')).status).toBe(401)
    })
  })

  it('answers 410 for a live token whose agent was deleted', async () => {
    await withServer(async (ctx) => {
      const t = issueToken('00000000-0000-4000-8000-000000000000', 's1')
      expect((await ctx.agentFetch(t, '/api/whoami')).status).toBe(410)
    })
  })
})
