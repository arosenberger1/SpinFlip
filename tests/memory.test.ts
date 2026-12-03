/**
 * Memory: checkpoint checks and storage, the memory routes and their access rules.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import { createAgent, deleteAgent, setAwakeCheckForTests } from '@lib/agents'
import { getConfig } from '@lib/config'
import { getDb } from '@lib/db'
import { resetDefinitionStoresForTests } from '@lib/definitions'
import { updateSettings } from '@lib/settings'
import { issueToken, revokeAll } from '@lib/tokens'
import { scanSecrets } from '@lib/secret-scan'
import { checkpointProblems, latestCheckpoint, listCheckpoints, newCheckpointId, readCheckpoint, saveCheckpoint } from '@lib/memory'
import { CHECKPOINT_SECTIONS } from '@shared/constants'
import type { Agent } from '@shared/types'
import { withServer, type HarnessContext } from './helpers/harness'

/** A valid checkpoint; `extra` is appended to the Progress section. */
export function checkpointText(extra = ''): string {
  return CHECKPOINT_SECTIONS.map((s) => `## ${s}\n${s === 'Progress' ? `Done some work.${extra}` : 'None'}\n`).join('\n')
}

const memDir = (agentId: string) => path.join(getConfig().home, 'memory', agentId)
let workDir: string

beforeEach(async () => {
  resetDefinitionStoresForTests()
  for (const f of [getConfig().agentsFile, getConfig().teamsFile, getConfig().settingsFile]) fs.rmSync(f, { force: true })
  fs.rmSync(path.join(getConfig().home, 'memory'), { recursive: true, force: true })
  workDir = fs.mkdtempSync(path.join(getConfig().home, 'work-'))
  setAwakeCheckForTests(async () => false)
  revokeAll()
})

async function agent(name: string): Promise<Agent> {
  const r = await createAgent({ name, provider: 'claude', workingDirectory: workDir })
  expect(r.status).toBe(201)
  return r.data as Agent
}

describe('checkpoint checks', () => {
  it('accepts the template, and reports every problem with a bad one', () => {
    expect(checkpointProblems(checkpointText())).toEqual([])
    expect(checkpointProblems('')).toEqual(['the checkpoint is empty'])
    const missing = checkpointText().replace('## Failed attempts\nNone\n', '').replace('## Keep\nNone\n', '## Notes\nx\n')
    const p = checkpointProblems(missing)
    expect(p).toContain('missing section "## Failed attempts"')
    expect(p).toContain('missing section "## Keep"')
    expect(p).toContain('unknown section "## Notes" (use ### inside a section)')
    const swapped = checkpointText().replace('## Objective', '## TMP').replace('## Progress', '## Objective').replace('## TMP', '## Progress')
    expect(checkpointProblems(swapped)).toEqual([`sections must be in this order: ${CHECKPOINT_SECTIONS.join(', ')}`])
    expect(checkpointProblems(checkpointText('x'.repeat(16_000)))[0]).toMatch(/limit is 16000/)
    // ### headings inside a section are fine
    expect(checkpointProblems(checkpointText('\n### Detail\nmore'))).toEqual([])
  })

  it('refuses each secret pattern, naming it but never echoing it', () => {
    // Built from pieces so secret scanners don't flag these fakes.
    const fakes: Record<string, string> = {
      'a private key block': '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----',
      'an AWS access key': 'AKIA' + 'ABCDEFGHIJKLMNOP',
      'a GitHub token': 'ghp_' + 'a'.repeat(36),
      'an Anthropic API key': 'sk-ant-' + 'b'.repeat(30),
      'an OpenAI API key': 'sk-proj-' + 'c'.repeat(30),
      'a Slack token': 'xoxb-' + '1234567890-abcdef',
      'a key, token or password assignment': 'API_KEY=' + 'Zx9'.repeat(8),
    }
    for (const [name, value] of Object.entries(fakes)) {
      expect(scanSecrets(`some text ${value} more`), name).toEqual([name])
      const problems = checkpointProblems(checkpointText(` ${value}`))
      expect(problems.join(), name).toContain(name)
      expect(problems.join(), name).not.toContain(value.slice(0, 12))
    }
  })

  it('refuses a live SpinFlip session token, but not a random string of the same shape', () => {
    const token = issueToken('agent-1', 'session-1')
    expect(scanSecrets(`my token is ${token}`)).toEqual(['a SpinFlip session token'])
    expect(scanSecrets('x'.repeat(43))).toEqual([])
  })

  it('ordinary prose and code are not secrets', () => {
    const prose = `
const token = crypto.randomBytes(32).toString('base64url')
password: see the vault entry for staging
Use sk-learn style naming; the AWS region is us-east-1.
key = getConfig().operatorKeyFile
The secret sauce is caching.`
    expect(scanSecrets(prose)).toEqual([])
  })
})

describe('checkpoint storage', () => {
  it('round-trips the header and text, newest first', async () => {
    const a = await agent('alice')
    const first = saveCheckpoint(a.id, { id: newCheckpointId(), text: checkpointText(' first'), reason: 'manual', sessionId: 's1', contextPct: 41.6 })
    const second = saveCheckpoint(a.id, { id: newCheckpointId(), text: checkpointText(' second'), reason: 'hibernate', sessionId: 's2' })
    expect(listCheckpoints(a.id).map((c) => c.id)).toEqual([second.id, first.id])
    const r = readCheckpoint(a.id, first.id)!
    expect(r.meta).toEqual({ id: first.id, agentId: a.id, sessionId: 's1', reason: 'manual', contextPct: 42, createdAt: first.createdAt })
    expect(r.text).toBe(checkpointText(' first'))
    expect(latestCheckpoint(a.id)!.meta.id).toBe(second.id)
    expect(readCheckpoint(a.id, 'chk-000000000000')).toBeNull()
    expect(readCheckpoint(a.id, '../x')).toBeNull()
  })

  it('two saves in the same millisecond give two files; pruning keeps the newest N', async () => {
    const a = await agent('alice')
    const now = vi.spyOn(Date.prototype, 'toISOString').mockReturnValue('2026-11-29T12:00:00.000Z')
    try {
      saveCheckpoint(a.id, { id: newCheckpointId(), text: checkpointText(), reason: 'manual', sessionId: 's' })
      saveCheckpoint(a.id, { id: newCheckpointId(), text: checkpointText(), reason: 'manual', sessionId: 's' })
    } finally {
      now.mockRestore()
    }
    expect(fs.readdirSync(memDir(a.id))).toHaveLength(2)
    await updateSettings({ checkpointsKept: 3 })
    const ids: string[] = []
    for (let i = 0; i < 4; i++) {
      ids.push(saveCheckpoint(a.id, { id: newCheckpointId(), text: checkpointText(` ${i}`), reason: 'manual', sessionId: 's' }).id)
      await new Promise((r) => setTimeout(r, 2))
    }
    expect(listCheckpoints(a.id).map((c) => c.id)).toEqual(ids.slice(1).reverse())
  })

  it('a crash at the rename leaves no partial checkpoint file', async () => {
    const a = await agent('alice')
    saveCheckpoint(a.id, { id: newCheckpointId(), text: checkpointText(), reason: 'manual', sessionId: 's' })
    const before = fs.readdirSync(memDir(a.id))
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('simulated crash')
    })
    try {
      expect(() => saveCheckpoint(a.id, { id: newCheckpointId(), text: checkpointText(), reason: 'manual', sessionId: 's' })).toThrow('simulated crash')
    } finally {
      rename.mockRestore()
    }
    expect(fs.readdirSync(memDir(a.id))).toEqual(before)
  })

  it('deleting an agent deletes its memory and reports how many checkpoints went', async () => {
    const a = await agent('alice')
    saveCheckpoint(a.id, { id: newCheckpointId(), text: checkpointText(), reason: 'manual', sessionId: 's' })
    saveCheckpoint(a.id, { id: newCheckpointId(), text: checkpointText(), reason: 'manual', sessionId: 's' })
    const r = await deleteAgent('alice')
    expect(r.data).toMatchObject({ checkpoints: 2 })
    expect(fs.existsSync(memDir(a.id))).toBe(false)
  })
})

describe('memory routes', () => {
  async function setup(ctx: HarnessContext) {
    const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
    const ids: Record<string, string> = {}
    for (const name of ['alice', 'bob', 'carol']) {
      const r = await ctx.operatorFetch('/api/agents', { method: 'POST', body: JSON.stringify({ name, provider: 'fake', workingDirectory: dir }) })
      ids[name] = (await r.json()).id
    }
    await ctx.operatorFetch('/api/teams', { method: 'POST', body: JSON.stringify({ name: 'dev', agentIds: ['alice', 'bob'], leadAgentId: 'alice' }) })
    const tokens: Record<string, string> = {}
    const tok = (n: string) => (tokens[n] ??= ctx.liveAgentToken(ids[n], n))
    return { ids, tok }
  }
  const post = (body: unknown, method = 'POST'): RequestInit => ({ method, body: JSON.stringify(body) })
  const auditRows = (action: string) =>
    getDb().prepare('SELECT actor, target, detail FROM audit WHERE action = ?').all(action) as { actor: string; target: string; detail: string }[]

  it('an agent saves and shows its own memory; rejections and saves are audited without text', async () => {
    await withServer(async (ctx) => {
      const { ids, tok } = await setup(ctx)
      const alice = tok('alice')
      const bad = await ctx.agentFetch(alice, '/api/memory/checkpoints', post({ text: '## Objective\nsecret-free but incomplete' }))
      expect(bad.status).toBe(400)
      const err = (await bad.json()).error
      expect(err.code).toBe('validation_failed')
      expect(err.details.problems).toContain('missing section "## Keep"')
      const ok = await ctx.agentFetch(alice, '/api/memory/checkpoints', post({ text: checkpointText() }))
      expect(ok.status).toBe(201)
      const { checkpointId } = await ok.json()
      expect(checkpointId).toMatch(/^chk-[0-9a-f]{12}$/)
      expect(listCheckpoints(ids.alice)[0]).toMatchObject({ id: checkpointId, reason: 'manual' })
      const shown = await (await ctx.agentFetch(alice, '/api/memory/show')).json()
      expect(shown.text).toContain('## Objective')
      expect(auditRows('checkpoint_rejected')).toHaveLength(1)
      const saved = auditRows('checkpoint_saved')
      expect(saved).toHaveLength(1)
      expect(saved[0]).toMatchObject({ actor: 'alice', target: 'alice' })
      expect(saved[0].detail).not.toContain('Objective')
      // The operator reads it by id; agents can't use the operator routes.
      const list = await (await ctx.operatorFetch('/api/agents/alice/checkpoints')).json()
      expect(list.checkpoints.map((c: { id: string }) => c.id)).toEqual([checkpointId])
      const one = await (await ctx.operatorFetch(`/api/agents/alice/checkpoints/${checkpointId}`)).json()
      expect(one.text).toContain('## Keep')
      expect((await ctx.agentFetch(tok('bob'), '/api/agents/alice/checkpoints')).status).toBe(403)
      expect((await ctx.operatorFetch('/api/memory/checkpoints', post({ text: checkpointText() }))).status).toBe(403)
    })
  })

  it('a save is refused with memory_off when memory is off for the agent', async () => {
    await withServer(async (ctx) => {
      const { tok } = await setup(ctx)
      await ctx.operatorFetch('/api/agents/alice', post({ memory: false }, 'PATCH'))
      const r = await ctx.agentFetch(tok('alice'), '/api/memory/checkpoints', post({ text: checkpointText() }))
      expect(r.status).toBe(409)
      expect((await r.json()).error.code).toBe('memory_off')
    })
  })
})
