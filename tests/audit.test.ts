import { describe, it, expect, beforeEach } from 'vitest'
import fs from 'fs'
import path from 'path'
import { audit, auditForTeam, scrubDetail, auditAuthFail, resetAuditRateLimitForTests, type AuditRow } from '@lib/audit'
import { getDb, closeDb } from '@lib/db'
import { getConfig } from '@lib/config'
import { createAgent, setAwakeCheckForTests } from '@lib/agents'
import { createTeam } from '@lib/teams'
import { resetDefinitionStoresForTests } from '@lib/definitions'
import { withServer } from './helpers/harness'

beforeEach(() => {
  closeDb()
  for (const f of [getConfig().dbPath, getConfig().agentsFile, getConfig().teamsFile]) fs.rmSync(f, { force: true })
  resetDefinitionStoresForTests()
  resetAuditRateLimitForTests()
  setAwakeCheckForTests(async () => false)
})

const rows = () => getDb().prepare('SELECT * FROM audit ORDER BY id').all() as AuditRow[]

describe('audit', () => {
  it('inserts a row with all fields', () => {
    audit('wake', 'alice', { sessionId: 's1', target: 'bob', messageId: 'm1', detail: { cwd: '/w' } })
    expect(rows()[0]).toMatchObject({ actor: 'alice', action: 'wake', session_id: 's1', target: 'bob', message_id: 'm1', detail: '{"cwd":"/w"}' })
    expect(rows()[0].ts).toMatch(/^\d{4}-\d\d-\d\dT/)
  })

  it('scrubs secrets and bodies from detail, at any depth', () => {
    const scrubbed = scrubDetail({
      cwd: '/w',
      token: 't',
      apiKey: 'k',
      SECRET: 's',
      Cookie: 'c',
      authorization: 'a',
      body: 'hello',
      nested: { sessionToken: 'x', keep: 1, list: [{ password: 'p', ok: true }] },
    })
    expect(scrubbed).toEqual({ cwd: '/w', nested: { keep: 1, list: [{ ok: true }] } })
    audit('send', 'alice', { detail: { token: 'leak', subject: 'hi' } })
    expect(rows()[0].detail).toBe('{"subject":"hi"}')
  })

  it('filters by team: members, the team address and human', async () => {
    const dir = fs.mkdtempSync(path.join(getConfig().home, 'w-'))
    for (const n of ['alice', 'bob', 'carol']) await createAgent({ name: n, provider: 'claude', workingDirectory: dir })
    await createTeam({ name: 'dev', agentIds: ['alice', 'bob'] })
    audit('wake', 'alice', { target: 'alice' })
    audit('send', 'carol', { target: 'bob' })
    audit('send', 'carol', { target: 'team:dev' })
    audit('login', 'human')
    audit('send', 'carol', { target: 'carol' }) // not this team
    const page = auditForTeam('dev')!
    expect(page.items.map((r) => `${r.actor}>${r.target}`)).toEqual(['human>null', 'carol>team:dev', 'carol>bob', 'alice>alice'])
    expect(auditForTeam('nope')).toBeNull()
    const p1 = auditForTeam('dev', { limit: 3 })!
    const p2 = auditForTeam('dev', { limit: 3, cursor: p1.nextCursor })!
    expect([...p1.items, ...p2.items]).toHaveLength(4)
  })

  it('rate-limits auth_fail rows to one per route per second', () => {
    expect(auditAuthFail('GET /api/x', {}, 1000)).toBe(true)
    expect(auditAuthFail('GET /api/x', {}, 1500)).toBe(false)
    expect(auditAuthFail('GET /api/y', {}, 1500)).toBe(true)
    expect(auditAuthFail('GET /api/x', {}, 2001)).toBe(true)
    expect(rows().filter((r) => r.action === 'auth_fail')).toHaveLength(3)
  })
})

describe('audit from the server', () => {
  it('records 401s (without credentials) and successful logins', async () => {
    await withServer(async (ctx) => {
      for (let i = 0; i < 5; i++) await ctx.agentFetch('not-a-real-token', '/api/whoami')
      await ctx.anonFetch('/login?key=wrong', { redirect: 'manual' })
      const key = fs.readFileSync(path.join(ctx.home, 'operator.key'), 'utf8').trim()
      await ctx.anonFetch(`/login?key=${key}`, { redirect: 'manual' })
      const all = getDb().prepare('SELECT * FROM audit ORDER BY id').all() as AuditRow[]
      const fails = all.filter((r) => r.action === 'auth_fail')
      expect(fails.map((r) => r.target)).toEqual(['GET /api/whoami', 'GET /login'])
      expect(JSON.parse(fails[0].detail!)).toMatchObject({ method: 'GET', path: '/api/whoami' })
      expect(all.some((r) => r.action === 'login' && r.actor === 'human')).toBe(true)
      expect(JSON.stringify(all)).not.toContain('not-a-real-token')
      expect(JSON.stringify(all)).not.toContain(key)
    })
  })
})
