import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'
import { withServer, type HarnessContext } from './helpers/harness'
import { issueToken } from '@lib/tokens'
import { getDb } from '@lib/db'

const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

async function mkAgent(ctx: HarnessContext, name: string): Promise<string> {
  const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
  const r = await ctx.operatorFetch('/api/agents', { method: 'POST', body: JSON.stringify({ name, provider: 'fake', workingDirectory: dir }) })
  return (await r.json()).id
}

const post = (body?: unknown): RequestInit => ({ method: 'POST', body: body ? JSON.stringify(body) : undefined })

/** A team `name` with these members; the first leads it. */
async function team(ctx: HarnessContext, name: string, members: string[]): Promise<void> {
  const r = await ctx.operatorFetch('/api/teams', { method: 'POST', body: JSON.stringify({ name, agentIds: members, leadAgentId: members[0] }) })
  expect(r.status).toBe(201)
}

describe.skipIf(!hasTmux)('lifecycle routes', () => {
  it('an agent can wake and hibernate a teammate; the audit actor is its name', async () => {
    await withServer(async (ctx) => {
      const aliceId = await mkAgent(ctx, 'alice')
      await mkAgent(ctx, 'bob')
      await team(ctx, 'dev', ['alice', 'bob'])
      const token = ctx.liveAgentToken(aliceId, 'alice')

      const w = await ctx.agentFetch(token, '/api/agents/bob/wake', post())
      expect(w.status).toBe(200)
      const woke = await w.json()
      expect(woke).toMatchObject({ agent: 'bob', status: 'online' })
      expect((await (await ctx.operatorFetch('/api/agents/bob')).json()).status).toBe('online')
      expect((await (await ctx.operatorFetch('/api/agents')).json()).agents.find((a: { name: string }) => a.name === 'bob').status).toBe('online')

      const h = await ctx.agentFetch(token, '/api/agents/bob/hibernate', post({ summary: false }))
      expect(await h.json()).toMatchObject({ agent: 'bob', status: 'hibernated' })

      // session_id is the CALLER's session; bob's new session is in detail.
      const rows = getDb().prepare(`SELECT action, actor, target, session_id, detail FROM audit WHERE action IN ('wake','hibernate') ORDER BY id`).all() as {
        detail: string
      }[]
      expect(rows).toMatchObject([
        { action: 'wake', actor: 'alice', target: 'bob', session_id: 'alice-session' },
        { action: 'hibernate', actor: 'alice', target: 'bob', session_id: 'alice-session' },
      ])
      expect(JSON.parse(rows[0].detail).sessionId).toBe(woke.sessionId)
    })
  }, 30_000)

  it('restart: the operator or any agent; the actor is recorded', async () => {
    await withServer(async (ctx) => {
      await mkAgent(ctx, 'alice')
      const bobId = await mkAgent(ctx, 'bob')
      const r = await ctx.operatorFetch('/api/agents/alice/restart', post())
      expect(await r.json()).toMatchObject({ status: 'online' })
      const bob = ctx.liveAgentToken(bobId, 'bob')
      const byAgent = await ctx.agentFetch(bob, '/api/agents/alice/restart', post())
      expect(await byAgent.json()).toMatchObject({ agent: 'alice', status: 'online' })
      expect(getDb().prepare(`SELECT actor FROM audit WHERE action = 'restart' ORDER BY id`).all()).toEqual([{ actor: 'human' }, { actor: 'bob' }])
      await ctx.operatorFetch('/api/agents/alice/hibernate', post({ summary: false }))
    })
  }, 40_000)

  it('any agent can wake and hibernate another, in its team, another team or no team', async () => {
    await withServer(async (ctx) => {
      const ids: Record<string, string> = {}
      for (const n of ['mo', 'ned', 'zed', 'solo']) ids[n] = await mkAgent(ctx, n)
      await team(ctx, 'dev', ['mo', 'ned'])
      await team(ctx, 'ops', ['zed'])
      const mo = ctx.liveAgentToken(ids.mo, 'mo')
      const call = async (verb: string, target: string) =>
        (await ctx.agentFetch(mo, `/api/agents/${target}/${verb}`, post(verb === 'hibernate' ? { summary: false } : undefined))).status
      for (const target of ['ned', 'zed', 'solo']) {
        expect(await call('wake', target)).toBe(200)
        expect(await call('hibernate', target)).toBe(200)
      }
      expect(await call('wake', 'nobody')).toBe(404)
    })
  }, 40_000)

  it('hibernate with summary: 202, a checkpoint, then hibernated; 409 while one is in progress', async () => {
    await withServer(async (ctx) => {
      const aliceId = await mkAgent(ctx, 'alice')
      const token = ctx.liveAgentToken(aliceId, 'alice')
      await mkAgent(ctx, 'bob')
      await team(ctx, 'dev', ['alice', 'bob'])
      expect((await ctx.operatorFetch('/api/agents/bob/wake', post())).status).toBe(200)
      const h = await ctx.agentFetch(token, '/api/agents/bob/hibernate', post())
      expect(h.status).toBe(202)
      const body = await h.json()
      expect(body).toMatchObject({ agent: 'bob', status: 'online', checkpointRequested: true })
      expect(body.checkpointId).toMatch(/^chk-[0-9a-f]{12}$/)
      expect((await (await ctx.operatorFetch('/api/agents/bob')).json()).checkpointPending).toBe(true)
      expect((await ctx.operatorFetch('/api/agents/bob/hibernate', post())).status).toBe(409)
      // The fake agent saves a valid checkpoint by default; then bob is hibernated.
      const start = Date.now()
      while ((await (await ctx.operatorFetch('/api/agents/bob')).json()).status !== 'hibernated') {
        if (Date.now() - start > 15_000) throw new Error('bob was not hibernated after its checkpoint')
        await new Promise((r) => setTimeout(r, 200))
      }
      const cps = await (await ctx.operatorFetch('/api/agents/bob/checkpoints')).json()
      expect(cps.checkpoints[0]).toMatchObject({ id: body.checkpointId, reason: 'hibernate' })
      const rows = getDb().prepare(`SELECT action, actor FROM audit WHERE action IN ('checkpoint_saved','hibernate') ORDER BY id`).all()
      expect(rows).toEqual([
        { action: 'checkpoint_saved', actor: 'bob' },
        { action: 'hibernate', actor: 'alice' },
      ])
    })
  }, 40_000)

  it('hibernate is plain with memory off, for an agent that is not online, and with summary: false', async () => {
    await withServer(async (ctx) => {
      await mkAgent(ctx, 'bob')
      await ctx.operatorFetch('/api/agents/bob', { method: 'PATCH', body: JSON.stringify({ memory: false }) })
      expect((await ctx.operatorFetch('/api/agents/bob/wake', post())).status).toBe(200)
      const off = await ctx.operatorFetch('/api/agents/bob/hibernate', post())
      expect(off.status).toBe(200)
      expect(await off.json()).toMatchObject({ status: 'hibernated' })
      // Not online: plain (and a no-op).
      const idle = await ctx.operatorFetch('/api/agents/bob/hibernate', post({ summary: true }))
      expect(await idle.json()).toMatchObject({ status: 'hibernated' })
      await ctx.operatorFetch('/api/agents/bob', { method: 'PATCH', body: JSON.stringify({ memory: null }) })
      expect((await ctx.operatorFetch('/api/agents/bob/wake', post())).status).toBe(200)
      const plain = await ctx.operatorFetch('/api/agents/bob/hibernate', post({ summary: false }))
      expect(await plain.json()).toMatchObject({ status: 'hibernated' })
      expect((await ctx.operatorFetch('/api/agents/bob/hibernate', post({ summary: 'yes' }))).status).toBe(400)
      expect(getDb().prepare(`SELECT COUNT(*) AS n FROM audit WHERE action LIKE 'checkpoint%'`).get()).toEqual({ n: 0 })
    })
  }, 40_000)

  it('passes the workingDirectory override and reports errors', async () => {
    await withServer(async (ctx) => {
      await mkAgent(ctx, 'alice')
      const bad = await ctx.operatorFetch('/api/agents/alice/wake', post({ workingDirectory: '/no/such' }))
      expect(bad.status).toBe(400)
      expect((await bad.json()).error.field).toBe('workingDirectory')
      expect((await ctx.operatorFetch('/api/agents/nobody/wake', post())).status).toBe(404)
      expect((await ctx.anonFetch('/api/agents/alice/wake', post())).status).toBe(401)
    })
  })

  it('a token whose agent was deleted gets 410', async () => {
    await withServer(async (ctx) => {
      await mkAgent(ctx, 'bob')
      const ghost = issueToken('00000000-0000-4000-8000-000000000000', 's')
      expect((await ctx.agentFetch(ghost, '/api/agents/bob/wake', post())).status).toBe(410)
    })
  })
})
