import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { createAgent, getAgent, listAgents, updateAgent, deleteAgent, agentsHealth, setAwakeCheckForTests, isSafeCliArgs } from '@lib/agents'
import { getConfig } from '@lib/config'
import { resetDefinitionStoresForTests } from '@lib/definitions'
import type { Agent } from '@shared/types'

let workDir: string
let awake = new Set<string>()

beforeEach(() => {
  resetDefinitionStoresForTests()
  for (const f of [getConfig().agentsFile]) fs.rmSync(f, { force: true })
  fs.rmSync(getConfig().backupsDir, { recursive: true, force: true })
  workDir = fs.mkdtempSync(path.join(getConfig().home, 'work-'))
  awake = new Set()
  setAwakeCheckForTests(async (name) => awake.has(name))
})

afterEach(() => setAwakeCheckForTests(null))

const base = () => ({ name: 'alice', provider: 'claude' as const, workingDirectory: workDir })

async function mk(over: Record<string, unknown> = {}): Promise<Agent> {
  const r = await createAgent({ ...base(), ...over } as never)
  expect(r.status).toBe(201)
  return r.data as Agent
}

describe('agents repository', () => {
  it('creates, reads by id and name, updates and deletes', async () => {
    const a = await mk({ label: 'Alice', model: 'opus-4.5', startPrompt: 'hi' })
    expect(a.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(getAgent(a.id)?.name).toBe('alice')
    expect(getAgent('alice')?.id).toBe(a.id)
    expect(listAgents()).toHaveLength(1)

    const u = await updateAgent('alice', { label: null, model: 'sonnet', name: 'alicia' })
    expect(u.status).toBe(200)
    expect(getAgent(a.id)).toMatchObject({ name: 'alicia', model: 'sonnet' })
    expect(getAgent(a.id)?.label).toBeUndefined()

    const { issueToken, resolveToken } = await import('@lib/tokens')
    const token = issueToken(a.id, 's')
    expect((await deleteAgent(a.id)).status).toBe(200)
    expect(resolveToken(token)).toBeNull()
    expect(listAgents()).toEqual([])
    expect((await deleteAgent(a.id)).status).toBe(404)
  })

  it('writes pretty JSON with a fixed key order', async () => {
    await mk({ startPrompt: 'go', label: 'A' })
    const text = fs.readFileSync(getConfig().agentsFile, 'utf8')
    const keys = Object.keys(JSON.parse(text).agents[0])
    expect(keys).toEqual(['id', 'name', 'label', 'provider', 'workingDirectory', 'startPrompt', 'createdAt', 'updatedAt'])
    expect(text).toMatch(/^\{\n {2}"version": 1,/)
  })

  it('rejects each invalid field', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ name: 'Bad Name' }, 'name'],
      [{ name: 'human' }, 'name'],
      [{ provider: 'gpt' }, 'provider'],
      [{ provider: 'fake' }, 'provider'], // fake provider not enabled
      [{ workingDirectory: 'relative/dir' }, 'workingDirectory'],
      [{ workingDirectory: '/definitely/not/here' }, 'workingDirectory'],
      [{ cliArgs: '--x; rm -rf /' }, 'cliArgs'],
      [{ cliArgs: '--x $(id)' }, 'cliArgs'],
      [{ cliArgs: '--x\n--y' }, 'cliArgs'],
      [{ model: 'opus"; echo' }, 'model'],
      [{ permissionMode: 'a b' }, 'permissionMode'],
      [{ permissionMode: 'read-only' }, 'permissionMode'], // a codex mode, not a claude one
    ]
    for (const [over, field] of cases) {
      const r = await createAgent({ ...base(), ...over } as never)
      expect(r.status, JSON.stringify(over)).toBe(400)
      expect((r.data as { field?: string }).field).toBe(field)
    }
    expect((await createAgent({ provider: 'claude', workingDirectory: workDir } as never)).status).toBe(400)
    expect(listAgents()).toEqual([])
  })

  it('checks permissionMode against the provider, and drops it when switching providers', async () => {
    const a = await mk({ permissionMode: 'plan' })
    expect((await updateAgent(a.id, { permissionMode: 'acceptEdits' })).status).toBe(200)
    const r = await updateAgent(a.id, { provider: 'codex' })
    expect(r.status).toBe(200)
    expect(getAgent(a.id)?.permissionMode).toBeUndefined()
    expect((await updateAgent(a.id, { permissionMode: 'never-ask' })).status).toBe(200)
    expect((await updateAgent(a.id, { permissionMode: 'acceptEdits' })).status).toBe(400)
  })

  it('cliArgs sanitizer allows ordinary flags', () => {
    expect(isSafeCliArgs('--verbose --max-turns 5 "quoted arg"')).toBe(true)
    for (const bad of ['a;b', 'a&b', 'a|b', 'a`b`', 'a$(b)', 'a\nb']) expect(isSafeCliArgs(bad)).toBe(false)
  })

  it('rejects a duplicate name, on create and on rename', async () => {
    await mk()
    await mk({ name: 'bob' })
    expect((await createAgent(base())).status).toBe(409)
    expect((await updateAgent('bob', { name: 'alice' })).status).toBe(409)
  })

  it('refuses to rename or delete an awake agent', async () => {
    const a = await mk()
    awake.add('alice')
    expect((await updateAgent(a.id, { name: 'alicia' })).status).toBe(400)
    expect((await deleteAgent(a.id)).status).toBe(400)
    // other edits are fine while awake
    expect((await updateAgent(a.id, { label: 'A' })).status).toBe(200)
  })

  it('rejects unknown and uneditable fields in a patch', async () => {
    const a = await mk()
    expect((await updateAgent(a.id, { id: 'x' } as never)).status).toBe(400)
    expect((await updateAgent(a.id, { createdAt: 'x' } as never)).status).toBe(400)
    expect((await updateAgent(a.id, { workingDirectory: null } as never)).status).toBe(400)
  })

  it('deletes the avatar file with the agent', async () => {
    const a = await mk()
    fs.mkdirSync(getConfig().avatarsDir, { recursive: true })
    const avatar = path.join(getConfig().avatarsDir, `${a.id}.png`)
    fs.writeFileSync(avatar, 'x')
    const { setAgentAvatarFile } = await import('@lib/agents')
    await setAgentAvatarFile(a.id, `${a.id}.png`)
    expect((await deleteAgent(a.id)).status).toBe(200)
    expect(fs.existsSync(avatar)).toBe(false)
  })
})

describe('hand-edited agents.json', () => {
  const entry = (name: string, id = crypto.randomUUID(), dir = '') => ({
    id,
    name,
    provider: 'claude',
    workingDirectory: dir || workDir,
    createdAt: 't',
    updatedAt: 't',
  })

  it('reports duplicate names as an error and blocks writes', async () => {
    fs.writeFileSync(getConfig().agentsFile, JSON.stringify({ version: 1, agents: [entry('dup'), entry('dup')] }))
    const h = agentsHealth()
    expect(h.ok).toBe(false)
    expect(h.errors.join()).toMatch(/duplicate name dup/)
    const r = await createAgent({ ...base(), name: 'new' })
    expect(r.status).toBe(409)
    expect((r.data as { error: string }).error).toBe('definitions_invalid')
  })

  it('treats a missing working directory as a warning, not an error', () => {
    fs.writeFileSync(getConfig().agentsFile, JSON.stringify({ version: 1, agents: [entry('moved', undefined, '/no/such/dir')] }))
    const h = agentsHealth()
    expect(h.ok).toBe(true)
    expect(h.warnings.join()).toMatch(/does not exist/)
    expect(getAgent('moved')).toBeDefined()
  })

  it('picks up a hand edit without a restart', async () => {
    await mk()
    const file = JSON.parse(fs.readFileSync(getConfig().agentsFile, 'utf8'))
    file.agents[0].label = 'Edited by hand'
    fs.writeFileSync(getConfig().agentsFile, JSON.stringify(file) + '\n'.repeat(3))
    expect(getAgent('alice')?.label).toBe('Edited by hand')
  })

  it('accepts the fake provider only when enabled', () => {
    const fake = { ...entry('f'), provider: 'fake' }
    fs.writeFileSync(getConfig().agentsFile, JSON.stringify({ version: 1, agents: [fake] }))
    expect(agentsHealth().ok).toBe(false)
    process.env.SPINFLIP_ENABLE_FAKE_PROVIDER = '1'
    try {
      fs.appendFileSync(getConfig().agentsFile, ' ') // force a reload
      expect(agentsHealth().ok).toBe(true)
    } finally {
      delete process.env.SPINFLIP_ENABLE_FAKE_PROVIDER
    }
  })
})
