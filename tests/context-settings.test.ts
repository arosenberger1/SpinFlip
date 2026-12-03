import { describe, it, expect, beforeEach } from 'vitest'
import fs from 'fs'
import path from 'path'
import { createAgent, getAgent, setAwakeCheckForTests, updateAgent } from '@lib/agents'
import { createTeam, updateTeam } from '@lib/teams'
import { getConfig } from '@lib/config'
import { resetDefinitionStoresForTests } from '@lib/definitions'
import { getSettings, settingsHealth, updateSettings } from '@lib/settings'
import { effectiveContext, providerCanCompact } from '@lib/context-settings'
import { getProvider } from '@lib/providers'
import { hibernate, wake } from '@lib/lifecycle'
import { execFileSync } from 'child_process'
import type { Agent, ContextThreshold } from '@shared/types'
import { withServer } from './helpers/harness'

let workDir: string

const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

beforeEach(() => {
  resetDefinitionStoresForTests()
  for (const f of [getConfig().agentsFile, getConfig().teamsFile, getConfig().settingsFile]) fs.rmSync(f, { force: true })
  workDir = fs.mkdtempSync(path.join(getConfig().home, 'work-'))
  setAwakeCheckForTests(async () => false)
})

async function agent(name: string, extra: Record<string, unknown> = {}): Promise<Agent> {
  const r = await createAgent({ name, provider: 'claude', workingDirectory: workDir, ...extra })
  expect(r.status, JSON.stringify(r.data)).toBe(201)
  return r.data as Agent
}
const fresh = (name: string) => effectiveContext(getAgent(name)!)
const th = (thresholdPct: number, action: ContextThreshold['action'], enabled = true): ContextThreshold => ({ enabled, thresholdPct, action })

describe('global settings', () => {
  it('defaults without a file: memory on, threshold off at 75% restart, 5 minutes, 20 kept', () => {
    expect(getSettings()).toEqual({
      memory: true,
      contextThreshold: { enabled: false, thresholdPct: 75, action: 'restart' },
      checkpointTimeoutMin: 5,
      checkpointsKept: 20,
    })
    expect(settingsHealth().ok).toBe(true)
  })

  it('the upgrade case: existing agents and teams with no settings resolve to memory on and threshold off', async () => {
    // agents.json and teams.json from before this feature: no memory or threshold fields anywhere.
    const a = await agent('alice')
    await createTeam({ name: 'dev', agentIds: [a.id] })
    await agent('bob')
    for (const name of ['alice', 'bob']) {
      const c = fresh(name)
      expect(c.memory).toEqual({ enabled: true, source: 'global' })
      expect(c.threshold).toMatchObject({ enabled: false, source: 'global', effectiveAction: null })
    }
  })

  it('range checks: 10 and 90 are accepted; 9, 91, fractions, bad actions and limits are refused', async () => {
    expect((await updateSettings({ contextThreshold: th(10, 'compact') })).status).toBe(200)
    expect((await updateSettings({ contextThreshold: th(90, 'hibernate') })).status).toBe(200)
    for (const bad of [th(9, 'compact'), th(91, 'compact'), th(50.5, 'compact'), { enabled: true, thresholdPct: 50, action: 'clear' }]) {
      const r = await updateSettings({ contextThreshold: bad as ContextThreshold })
      expect(r.status, JSON.stringify(bad)).toBe(400)
    }
    expect((await updateSettings({ checkpointTimeoutMin: 0 })).status).toBe(400)
    expect((await updateSettings({ checkpointTimeoutMin: 61 })).status).toBe(400)
    expect((await updateSettings({ checkpointsKept: 201 })).status).toBe(400)
    expect((await updateSettings({ memory: 'yes' as unknown as boolean })).status).toBe(400)
    const r = await updateSettings({ checkpointTimeoutMin: 60, checkpointsKept: 1, memory: false })
    expect(r.status).toBe(200)
    expect(getSettings()).toMatchObject({ checkpointTimeoutMin: 60, checkpointsKept: 1, memory: false, contextThreshold: th(90, 'hibernate') })
  })

  it('a hand-edited invalid settings.json is reported', () => {
    fs.writeFileSync(getConfig().settingsFile, JSON.stringify({ version: 1, contextThreshold: th(95, 'compact') }))
    const h = settingsHealth()
    expect(h.ok).toBe(false)
    expect(h.errors.join()).toMatch(/thresholdPct/)
  })
})

describe('effective settings', () => {
  it('resolves memory and threshold separately: the agent, then global', async () => {
    await updateSettings({ memory: true, contextThreshold: th(75, 'compact') })
    const a = await agent('alice', { memory: false })
    await createTeam({ name: 'dev', agentIds: [a.id] })
    expect(fresh('alice').memory).toEqual({ enabled: false, source: 'agent' })
    expect(fresh('alice').threshold).toMatchObject({ thresholdPct: 75, source: 'global' })
    // the agent's own threshold applies as a whole
    await updateAgent('alice', { contextThreshold: th(40, 'compact', false) })
    expect(fresh('alice').threshold).toMatchObject({ enabled: false, thresholdPct: 40, source: 'agent', effectiveAction: null })
    // clearing falls back to global; a team has no settings of its own
    await updateAgent('alice', { contextThreshold: null, memory: null })
    expect(getAgent('alice')).not.toHaveProperty('contextThreshold')
    expect(fresh('alice').threshold.source).toBe('global')
    expect(fresh('alice').memory).toEqual({ enabled: true, source: 'global' })
    expect((await updateTeam('dev', { memory: false } as never)).status).toBe(400)
  })

  it('restart and hibernate fall back to compact when memory is off, with a note', async () => {
    await agent('alice', { contextThreshold: th(60, 'restart'), memory: false })
    expect(fresh('alice').threshold).toMatchObject({ action: 'restart', effectiveAction: 'compact', note: 'Restart needs memory; compacting instead' })
    await updateAgent('alice', { contextThreshold: th(60, 'hibernate') })
    expect(fresh('alice').threshold).toMatchObject({ effectiveAction: 'compact', note: 'Hibernate needs memory; compacting instead' })
    await updateAgent('alice', { memory: true })
    expect(fresh('alice').threshold.effectiveAction).toBe('hibernate')
    expect(fresh('alice').threshold).not.toHaveProperty('note')
  })

  it('agents refuse invalid values', async () => {
    expect((await createAgent({ name: 'x', provider: 'claude', workingDirectory: workDir, contextThreshold: th(95, 'compact') })).status).toBe(400)
    await agent('alice')
    expect((await updateAgent('alice', { memory: 'no' as unknown as boolean })).status).toBe(400)
  })
})

describe('settings routes', () => {
  it('GET is open to agents, PATCH is operator only; agent views carry effectiveContext', async () => {
    await withServer(async (ctx) => {
      const r = await ctx.operatorFetch('/api/settings', { method: 'PATCH', body: JSON.stringify({ contextThreshold: th(60, 'compact') }) })
      expect(r.status).toBe(200)
      expect((await r.json()).contextThreshold).toEqual(th(60, 'compact'))
      const a = (await (
        await ctx.operatorFetch('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'alice', provider: 'fake', workingDirectory: ctx.home }) })
      ).json()) as Agent
      const t = ctx.liveAgentToken(a.id, a.name)
      expect((await ctx.agentFetch(t, '/api/settings')).status).toBe(200)
      expect((await ctx.agentFetch(t, '/api/settings', { method: 'PATCH', body: JSON.stringify({ memory: false }) })).status).toBe(403)
      const view = await (await ctx.operatorFetch('/api/agents/alice')).json()
      expect(view.effectiveContext.threshold).toMatchObject({ thresholdPct: 60, effectiveAction: 'compact', source: 'global' })
      const health = await (await ctx.operatorFetch('/api/definitions/health')).json()
      expect(health.settings.ok).toBe(true)
    })
  })
})

describe('provider compact commands', () => {
  it('Claude and Codex compact with /compact, Cursor with /summarize', () => {
    expect(getProvider('claude').compactCommand).toBe('/compact')
    expect(getProvider('codex').compactCommand).toBe('/compact')
    expect(getProvider('cursor').compactCommand).toBe('/summarize')
    for (const p of ['claude', 'codex', 'cursor'] as const) expect(providerCanCompact(p)).toBe(true)
  })

  it('compact is inactive, with a note, for a provider without a compact command', async () => {
    const claude = getProvider('claude') as { compactCommand?: string }
    const saved = claude.compactCommand
    delete claude.compactCommand
    try {
      await agent('alice', { contextThreshold: th(60, 'compact') })
      expect(fresh('alice').threshold).toMatchObject({ effectiveAction: null, note: "This provider can't compact, so the threshold is inactive" })
      // Restart doesn't need compact support.
      await updateAgent('alice', { contextThreshold: th(60, 'restart') })
      expect(fresh('alice').threshold.effectiveAction).toBe('restart')
      // Memory off makes restart fall back to compact, which this provider can't do.
      await updateAgent('alice', { memory: false })
      expect(fresh('alice').threshold).toMatchObject({
        effectiveAction: null,
        note: "Restart needs memory; compacting instead. This provider can't compact, so the threshold is inactive",
      })
    } finally {
      claude.compactCommand = saved
    }
  })
})

describe.skipIf(!hasTmux)('the fake agent reports context use', () => {
  it('/context reports a percentage; /compact reports a third of it', async () => {
    await withServer(async (ctx) => {
      const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
      await ctx.operatorFetch('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'alice', provider: 'fake', workingDirectory: dir }) })
      expect((await wake('alice', {}, 'human')).data).toMatchObject({ status: 'online' })
      const type = (text: string) => {
        ctx.tmux(['send-keys', '-t', '=alice:', '-l', text])
        ctx.tmux(['send-keys', '-t', '=alice:', 'Enter'])
      }
      const live = async () => (await (await ctx.operatorFetch('/api/agents/alice')).json()).live
      const until = async (fn: () => Promise<boolean>) => {
        const end = Date.now() + 5000
        while (!(await fn())) {
          if (Date.now() > end) throw new Error('timed out')
          await new Promise((r) => setTimeout(r, 100))
        }
      }
      type('/context 81')
      await until(async () => (await live())?.contextPct === 81)
      type('/compact')
      await until(async () => (await live())?.contextPct === 27)
      await hibernate('alice', 'human')
    })
  }, 30_000)
})
