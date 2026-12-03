/**
 * The agent-side `spinflip` CLI.
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'
import { withServer, type HarnessContext } from './helpers/harness'
import { cli } from './helpers/cli'
import { wake, hibernate, getStatus } from '@lib/lifecycle'
import { inbox, getMessage } from '@lib/messages'
import { getDb } from '@lib/db'
import { CHECKPOINT_SECTIONS } from '@shared/constants'

const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

async function mkAgents(ctx: HarnessContext, extra: Record<string, Record<string, unknown>> = {}) {
  const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
  const ids: Record<string, string> = {}
  for (const name of ['alice', 'bob']) {
    const r = await ctx.operatorFetch('/api/agents', {
      method: 'POST',
      body: JSON.stringify({ name, provider: 'fake', workingDirectory: dir, ...(extra[name] ?? {}) }),
    })
    ids[name] = (await r.json()).id
  }
  await ctx.operatorFetch('/api/teams', { method: 'POST', body: JSON.stringify({ name: 'dev', agentIds: ['alice', 'bob'] }) })
  return ids
}

const messageCount = () => (getDb().prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n

describe('spinflip CLI outside a session', () => {
  it('help works anywhere', async () => {
    const r = await cli(['help'])
    expect(r.code).toBe(0)
    expect(r.out).toContain('send <to> <subject> <body|->')
    expect(r.out).not.toContain('--from')
  })

  it('refuses to run without a session token (exit 2)', async () => {
    const r = await cli(['inbox'])
    expect(r.code).toBe(2)
    expect(r.err.trim()).toBe('spinflip: not inside a SpinFlip agent session')
  })

  it('has no --from option (exit 2)', async () => {
    const r = await cli(['send', 'bob', 's', 'b', '--from', 'carol'], { SPINFLIP_TOKEN: 'x', SPINFLIP_URL: 'http://127.0.0.1:1' })
    expect(r.code).toBe(2)
    expect(r.err).toContain('no --from option')
    expect((await cli(['send', '--from=carol', 'bob', 's', 'b'], { SPINFLIP_TOKEN: 'x', SPINFLIP_URL: 'http://127.0.0.1:1' })).code).toBe(2)
  })

  it('usage errors exit 2', async () => {
    const env = { SPINFLIP_TOKEN: 'x', SPINFLIP_URL: 'http://127.0.0.1:1' }
    expect((await cli(['send', 'bob'], env)).code).toBe(2)
    expect((await cli(['nonsense'], env)).code).toBe(2)
    expect((await cli(['inbox', '--limit'], env)).code).toBe(2)
  })
})

describe('spinflip CLI against a server', () => {
  it('a made-up token gets 401 (exit 1) and nothing is stored', async () => {
    await withServer(async (ctx) => {
      await mkAgents(ctx)
      const r = await cli(['send', 'bob', 'hi', 'forged'], { SPINFLIP_TOKEN: 'A'.repeat(43), SPINFLIP_URL: ctx.url })
      expect(r.code).toBe(1)
      expect(r.err.trim()).toBe('unauthorized: Authentication required')
      expect(messageCount()).toBe(0)
    })
  })

  it('memory save and memory show', async () => {
    await withServer(async (ctx) => {
      const ids = await mkAgents(ctx)
      const env = { SPINFLIP_TOKEN: ctx.liveAgentToken(ids.alice, 'alice'), SPINFLIP_URL: ctx.url }
      expect((await cli(['help'])).out).toContain('## Resume instructions')
      expect((await cli(['memory', 'show'], env)).out).toBe('Your brief is empty: no checkpoint.\n')

      const bad = await cli(['memory', 'save'], env, '## Objective\nonly this')
      expect(bad.code).toBe(1)
      expect(bad.err).toContain('validation_failed: missing section "## Progress"')
      const text = CHECKPOINT_SECTIONS.map((h) => `## ${h}\nNone\n`).join('\n')
      const file = path.join(ctx.home, 'checkpoint.md')
      fs.writeFileSync(file, text)
      const saved = await cli(['memory', 'save', '--file', file], env)
      expect(saved.out).toMatch(/^saved checkpoint chk-[0-9a-f]{12}$/m)
      expect((await cli(['memory', 'show'], env)).out).toContain('## Resume instructions')
    })
  })

  it('every command works with a real token', async () => {
    await withServer(async (ctx) => {
      const ids = await mkAgents(ctx)
      const env = { SPINFLIP_TOKEN: ctx.liveAgentToken(ids.alice, 'alice'), SPINFLIP_URL: ctx.url }
      const bobEnv = { SPINFLIP_TOKEN: ctx.liveAgentToken(ids.bob, 'bob'), SPINFLIP_URL: ctx.url }

      expect((await cli(['whoami'], env)).out.trim()).toBe('alice (agent) — team: dev')
      const sent = await cli(['send', 'bob', 'plan', '-'], env, 'body from stdin\nline 2')
      expect(sent.code).toBe(0)
      expect(sent.out).toMatch(/^sent 1 message: [0-9a-f-]{36}$/m)
      const id = sent.out.trim().split(' ').pop()!

      const list = await cli(['inbox', '--unread'], bobEnv)
      expect(list.out).toContain('alice')
      expect(list.out).toContain('plan')
      expect(list.out).not.toContain('body from stdin')
      const read = await cli(['read', id], bobEnv)
      expect(read.out).toContain('From:    alice')
      expect(read.out).toContain('body from stdin\nline 2')
      expect((await cli(['inbox', '--unread'], bobEnv)).out.trim()).toBe('(no messages)')

      expect((await cli(['reply', id, 'got it'], bobEnv)).code).toBe(0)
      expect(inbox('alice').items[0]).toMatchObject({ from: 'bob', subject: 'Re: plan' })
      expect(JSON.parse((await cli(['inbox', '--json'], env)).out).items).toHaveLength(1)

      const team = await cli(['team', 'dev'], env)
      expect(team.out).toMatch(/^dev$/m)
      expect(team.out).toMatch(/alice\s+online/)

      // A role shows in whoami and in the member list.
      await ctx.operatorFetch('/api/teams/dev', { method: 'PATCH', body: JSON.stringify({ roles: { alice: 'Backend' } }) })
      expect((await cli(['whoami'], env)).out.trim()).toBe('alice (agent) — team: dev, role: Backend')
      const withRoles = (await cli(['team', 'dev'], env)).out
      expect(withRoles).toMatch(/alice\s+Backend\s+online/)
      expect(withRoles).toMatch(/bob\s{2,}\S/)

      const missing = await cli(['read', 'no-such-id'], env)
      expect(missing.code).toBe(1)
      expect(missing.err).toMatch(/^not_found: /)
    })
  })

  it('paginates the inbox with --limit and --more', async () => {
    await withServer(async (ctx) => {
      const ids = await mkAgents(ctx)
      const env = { SPINFLIP_TOKEN: ctx.liveAgentToken(ids.bob, 'bob'), SPINFLIP_URL: ctx.url }
      for (let i = 0; i < 5; i++) await ctx.operatorFetch('/api/messages', { method: 'POST', body: JSON.stringify({ to: 'bob', subject: `m${i}`, body: 'x' }) })
      const p1 = (await cli(['inbox', '--limit', '3'], env)).out
      const cursor = /more: spinflip inbox --more (\S+)/.exec(p1)![1]
      const p2 = (await cli(['inbox', '--limit', '3', '--more', cursor], env)).out
      expect(p2).not.toContain('more:')
      expect((p1 + p2).match(/\bm\d\b/g)!.sort()).toEqual(['m0', 'm1', 'm2', 'm3', 'm4'])
    })
  })
})

describe.skipIf(!hasTmux)('spinflip from inside an agent session', () => {
  it('a fake agent runs spinflip send from its start prompt; the message reaches the other inbox', async () => {
    await withServer(async (ctx) => {
      await mkAgents(ctx, { alice: { startPrompt: '!spinflip send bob greetings hello-from-${agentName}' } })
      expect((await wake('alice', {}, 'human')).data).toMatchObject({ status: 'online' })
      const end = Date.now() + 8000
      while (inbox('bob').items.length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 100))
      const [m] = inbox('bob').items
      expect(m).toMatchObject({ from: 'alice', to: 'bob', subject: 'greetings' })
      expect(getMessage(m.id, 'bob').data).toMatchObject({ body: 'hello-from-alice' })
      await hibernate('alice', 'human')
    })
  }, 30_000)

  it('spinflip hibernate asks for a checkpoint first; --no-summary hibernates straight away', async () => {
    await withServer(async (ctx) => {
      const ids = await mkAgents(ctx)
      const env = { SPINFLIP_TOKEN: ctx.liveAgentToken(ids.alice, 'alice'), SPINFLIP_URL: ctx.url }
      expect((await wake('bob', {}, 'human')).data).toMatchObject({ status: 'online' })
      expect((await cli(['hibernate', 'bob'], env)).out.trim()).toBe('checkpoint requested; bob hibernates after saving')
      const end = Date.now() + 15_000
      while (getStatus(ids.bob) !== 'hibernated' && Date.now() < end) await new Promise((r) => setTimeout(r, 100))
      expect(getStatus(ids.bob)).toBe('hibernated')
      expect((await wake('bob', {}, 'human')).data).toMatchObject({ status: 'online' })
      expect((await cli(['hibernate', 'bob', '--no-summary'], env)).out.trim()).toBe('bob: hibernated')
      // Any agent can restart another.
      expect((await cli(['restart', 'bob'], env)).out.trim()).toBe('bob: online')
      await cli(['hibernate', 'bob', '--no-summary'], env)
    })
  }, 40_000)
})
