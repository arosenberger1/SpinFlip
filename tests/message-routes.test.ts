import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { withServer, type HarnessContext } from './helpers/harness'
import { revokeAgent } from '@lib/tokens'
import { getDb } from '@lib/db'

const post = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) })

async function setup(ctx: HarnessContext) {
  const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
  const ids: Record<string, string> = {}
  for (const name of ['alice', 'bob', 'carol']) {
    const r = await ctx.operatorFetch('/api/agents', post({ name, provider: 'claude', workingDirectory: dir }))
    ids[name] = (await r.json()).id
  }
  await ctx.operatorFetch('/api/teams', post({ name: 'dev', agentIds: ['alice', 'bob', 'carol'] }))
  const tokens = Object.fromEntries(Object.entries(ids).map(([n, id]) => [n, ctx.liveAgentToken(id, n)]))
  return { ids, tokens }
}

const count = () => (getDb().prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n

describe('message routes', () => {
  it('an agent message is stored with the sender taken from its token', async () => {
    await withServer(async (ctx) => {
      const { tokens } = await setup(ctx)
      const r = await ctx.agentFetch(tokens.alice, '/api/messages', post({ to: 'bob', subject: 'hi', body: 'hello bob' }))
      expect(r.status).toBe(201)
      const { ids } = await r.json()
      const inbox = await (await ctx.agentFetch(tokens.bob, '/api/messages/inbox')).json()
      expect(inbox.items).toHaveLength(1)
      expect(inbox.items[0]).toMatchObject({ id: ids[0], from: 'alice', to: 'bob', subject: 'hi' })
      expect(inbox.items[0]).not.toHaveProperty('body')
      // Reading marks it read and returns the body.
      const m = await (await ctx.agentFetch(tokens.bob, `/api/messages/${ids[0]}`)).json()
      expect(m).toMatchObject({ body: 'hello bob' })
      expect(m.readAt).toBeTruthy()
      expect((await (await ctx.agentFetch(tokens.bob, '/api/messages/inbox?unread=1')).json()).items).toHaveLength(0)
      // Someone else can't read it.
      expect((await ctx.agentFetch(tokens.carol, `/api/messages/${ids[0]}`)).status).toBe(404)
      // The audit row names the sender and its session.
      expect(getDb().prepare(`SELECT actor, session_id, target, message_id FROM audit WHERE action = 'send'`).get()).toEqual({
        actor: 'alice',
        session_id: 'alice-session',
        target: 'bob',
        message_id: ids[0],
      })
    })
  })

  it('rejects a body that includes from, storing nothing', async () => {
    await withServer(async (ctx) => {
      const { tokens } = await setup(ctx)
      for (const from of ['bob', 'alice', null]) {
        const r = await ctx.agentFetch(tokens.alice, '/api/messages', post({ from, to: 'carol', subject: 's', body: 'b' }))
        expect(r.status).toBe(400)
        expect((await r.json()).error.code).toBe('from_not_allowed')
      }
      expect(count()).toBe(0)
    })
  })

  it('a revoked token gets 401 and nothing is stored', async () => {
    await withServer(async (ctx) => {
      const { ids, tokens } = await setup(ctx)
      revokeAgent(ids.alice)
      expect((await ctx.agentFetch(tokens.alice, '/api/messages', post({ to: 'bob', subject: 's', body: 'b' }))).status).toBe(401)
      expect(count()).toBe(0)
    })
  })

  it('the operator sends as human and reads its own inbox', async () => {
    await withServer(async (ctx) => {
      const { tokens } = await setup(ctx)
      await ctx.operatorFetch('/api/messages', post({ to: 'bob', subject: 'from you', body: 'x' }))
      expect((await (await ctx.agentFetch(tokens.bob, '/api/messages/inbox')).json()).items[0].from).toBe('human')
      await ctx.agentFetch(tokens.bob, '/api/messages', post({ to: 'human', subject: 'status', body: 'done' }))
      const mine = await (await ctx.operatorFetch('/api/messages/inbox')).json()
      expect(mine.items.map((m: { from: string }) => m.from)).toEqual(['bob'])
    })
  })

  it('a team send fans out to the other members', async () => {
    await withServer(async (ctx) => {
      const { tokens } = await setup(ctx)
      const r = await ctx.agentFetch(tokens.alice, '/api/messages', post({ to: 'team:dev', subject: 'standup', body: 'go' }))
      const body = await r.json()
      expect(body.ids).toHaveLength(2)
      expect(body.broadcastId).toBeTruthy()
      for (const n of ['bob', 'carol']) {
        expect((await (await ctx.agentFetch(tokens[n], '/api/messages/inbox')).json()).items[0]).toMatchObject({ viaTeam: 'dev', from: 'alice' })
      }
      expect((await (await ctx.agentFetch(tokens.alice, '/api/messages/inbox')).json()).items).toHaveLength(0)
      const log = await (await ctx.operatorFetch('/api/teams/dev/messages')).json()
      expect(log.items).toHaveLength(2)
      const auditPage = await (await ctx.operatorFetch('/api/teams/dev/audit')).json()
      expect(auditPage.items[0]).toMatchObject({ action: 'send', actor: 'alice', target: 'team:dev' })
      expect(auditPage.items[0].detail.recipients.sort()).toEqual(['bob', 'carol'])
    })
  })

  it('replies thread back to the sender; from is refused there too', async () => {
    await withServer(async (ctx) => {
      const { tokens } = await setup(ctx)
      const { ids } = await (await ctx.agentFetch(tokens.alice, '/api/messages', post({ to: 'bob', subject: 'q', body: '?' }))).json()
      expect((await ctx.agentFetch(tokens.bob, `/api/messages/${ids[0]}/reply`, post({ body: 'a', from: 'carol' }))).status).toBe(400)
      const r = await ctx.agentFetch(tokens.bob, `/api/messages/${ids[0]}/reply`, post({ body: 'a' }))
      expect(r.status).toBe(201)
      const inbox = await (await ctx.agentFetch(tokens.alice, '/api/messages/inbox')).json()
      expect(inbox.items[0]).toMatchObject({ from: 'bob', subject: 'Re: q', inReplyTo: ids[0] })
      expect((await ctx.agentFetch(tokens.carol, `/api/messages/${ids[0]}/reply`, post({ body: 'x' }))).status).toBe(404)
    })
  })

  it('team logs are operator only; a bad cursor is 400; an unknown team is 404', async () => {
    await withServer(async (ctx) => {
      const { tokens } = await setup(ctx)
      expect((await ctx.agentFetch(tokens.alice, '/api/teams/dev/messages')).status).toBe(403)
      expect((await ctx.agentFetch(tokens.alice, '/api/teams/dev/audit')).status).toBe(403)
      expect((await ctx.operatorFetch('/api/teams/dev/messages?cursor=garbage')).status).toBe(400)
      expect((await ctx.operatorFetch('/api/teams/nope/messages')).status).toBe(404)
      expect((await ctx.operatorFetch('/api/teams/nope/audit')).status).toBe(404)
    })
  })
})
