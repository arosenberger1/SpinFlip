/**
 * Wake / hibernate / restart against real tmux with the fake provider.
 * Skipped when tmux isn't installed.
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'
import { withServer, type HarnessContext } from './helpers/harness'
import { wake, hibernate, restart, getStatus, renderStartPrompt } from '@lib/lifecycle'
import { getAgent } from '@lib/agents'
import { DEFAULT_START_PROMPT } from '@shared/constants'
import { hasToken } from '@lib/tokens'
import { tokens } from '@lib/state'
import { getDb } from '@lib/db'
import type { Agent } from '@shared/types'

const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

async function mkAgent(ctx: HarnessContext, name = 'alice', extra: Record<string, unknown> = {}): Promise<{ agent: Agent; dir: string }> {
  const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
  const r = await ctx.operatorFetch('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name, provider: 'fake', workingDirectory: dir, ...extra }),
  })
  expect(r.status).toBe(201)
  return { agent: await r.json(), dir }
}

const sessions = (ctx: HarnessContext): string[] => {
  try {
    return ctx.tmux(['list-sessions', '-F', '#{session_name}']).split('\n').filter(Boolean)
  } catch {
    return [] // tmux exits with its last session
  }
}

const pane = (ctx: HarnessContext, name: string) => ctx.tmux(['capture-pane', '-p', '-t', `=${name}:`, '-S', '-'])

async function until(fn: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 100))
  }
}

describe('renderStartPrompt', () => {
  it('fills in the agent name, directory and teams', () => {
    const a = { id: 'none', name: 'alice' } as Agent
    expect(renderStartPrompt('I am ${agentName} in ${workingDirectory} (${teams})', a, '/w')).toBe('I am alice in /w ()')
  })

  it('renders the default start prompt, which states the messaging rules', () => {
    const a = { id: 'none', name: 'alice' } as Agent
    const text = renderStartPrompt(DEFAULT_START_PROMPT, a, '/w')
    expect(text).toContain('You are alice')
    expect(text).toContain('working in /w')
    expect(text).not.toMatch(/\$\{/)
    expect(text).toContain('never send as another agent')
    expect(text).toMatch(/never read other agents' tokens/)
    expect(text).toMatch(/never type into another agent's terminal \(tmux send-keys\)/)
  })
})

describe.skipIf(!hasTmux)('lifecycle (fake provider)', () => {
  it('wake → online with the start prompt delivered; hibernate → session gone, token revoked', async () => {
    await withServer(async (ctx) => {
      const { agent } = await mkAgent(ctx, 'alice', { startPrompt: 'hello from ${agentName}' })
      const w = await wake('alice', {}, 'human')
      expect(w.status, JSON.stringify(w.data)).toBe(200)
      expect(w.data).toMatchObject({ agent: 'alice', status: 'online' })
      expect(getStatus(agent.id)).toBe('online')
      expect(hasToken(agent.id)).toBe(true)
      await until(() => pane(ctx, 'alice').includes('received: hello from alice'))

      const h = await hibernate('alice', 'human')
      expect(h.data).toMatchObject({ status: 'hibernated' })
      expect(sessions(ctx)).not.toContain('alice')
      expect(hasToken(agent.id)).toBe(false)
      expect(getStatus(agent.id)).toBe('hibernated')
      // Hibernating again is a no-op that succeeds.
      expect((await hibernate('alice', 'human')).status).toBe(200)

      const actions = getDb().prepare(`SELECT action, actor, target FROM audit WHERE action IN ('wake','hibernate') ORDER BY id`).all()
      expect(actions).toEqual([
        { action: 'wake', actor: 'human', target: 'alice' },
        { action: 'hibernate', actor: 'human', target: 'alice' },
      ])
    })
  }, 30_000)

  it('the token is in the agent process environment, but not in the pane or tmux environment', async () => {
    await withServer(async (ctx) => {
      await mkAgent(ctx)
      expect((await wake('alice', {}, 'human')).data).toMatchObject({ status: 'online' })
      const [hash] = [...tokens.keys()]
      expect(hash).toBeDefined()
      ctx.tmux(['send-keys', '-t', '=alice:', '-l', '!printenv SPINFLIP_TOKEN | wc -c'])
      ctx.tmux(['send-keys', '-t', '=alice:', 'Enter'])
      await until(() => /^44$/m.test(pane(ctx, 'alice')))
      ctx.tmux(['send-keys', '-t', '=alice:', '-l', '!printenv SPINFLIP_AGENT SPINFLIP_URL'])
      ctx.tmux(['send-keys', '-t', '=alice:', 'Enter'])
      await until(() => pane(ctx, 'alice').includes(ctx.url))

      // Recover the token from the agent's own process, then make sure it appears nowhere else.
      ctx.tmux(['send-keys', '-t', '=alice:', '-l', '!printenv SPINFLIP_TOKEN | rev'])
      ctx.tmux(['send-keys', '-t', '=alice:', 'Enter'])
      let token = ''
      await until(() => {
        const m = pane(ctx, 'alice').match(/^([A-Za-z0-9_-]{43})$/m)
        if (m) token = [...m[1]].reverse().join('')
        return !!m
      })
      const { hashToken } = await import('@lib/tokens')
      expect(hashToken(token)).toBe(hash)
      expect(pane(ctx, 'alice')).not.toContain(token)
      expect(ctx.tmux(['show-environment', '-t', '=alice'])).not.toContain(token)
      expect(ctx.tmux(['show-environment', '-g'])).not.toContain(token)
      await hibernate('alice', 'human')
    })
  }, 30_000)

  it('uses a workingDirectory override without saving it', async () => {
    await withServer(async (ctx) => {
      const { dir } = await mkAgent(ctx)
      const other = fs.mkdtempSync(path.join(ctx.home, 'override-'))
      expect((await wake('alice', { workingDirectory: other }, 'human')).data).toMatchObject({ status: 'online' })
      expect(ctx.tmux(['display-message', '-p', '-t', '=alice:', '#{pane_current_path}']).trim()).toBe(fs.realpathSync(other))
      expect(getAgent('alice')?.workingDirectory).toBe(dir)
      expect((await wake('bob-missing', {}, 'human')).status).toBe(404)
      await hibernate('alice', 'human')
      expect((await wake('alice', { workingDirectory: '/no/such/dir' }, 'human')).status).toBe(400)
    })
  }, 30_000)

  it('a prompt override replaces the start prompt; the audit row notes it without the text', async () => {
    await withServer(async (ctx) => {
      await mkAgent(ctx, 'alice', { startPrompt: 'hello from ${agentName}' })
      const w = await wake('alice', { prompt: 'scheduled job for ${agentName} in ${workingDirectory}' }, 'scheduler')
      expect(w.data).toMatchObject({ status: 'online' })
      await until(() => pane(ctx, 'alice').includes('received: scheduled job for alice in /'))
      await new Promise((r) => setTimeout(r, 1500)) // give a wrongly-typed start prompt time to show
      expect(pane(ctx, 'alice')).not.toContain('hello from')
      const row = getDb().prepare(`SELECT actor, detail FROM audit WHERE action = 'wake' ORDER BY id DESC LIMIT 1`).get() as { actor: string; detail: string }
      expect(row.actor).toBe('scheduler')
      expect(JSON.parse(row.detail)).toMatchObject({ promptOverride: true })
      expect(row.detail).not.toContain('scheduled job')
      await hibernate('alice', 'human')

      // A plain wake still types the start prompt, and its audit row has no override note.
      await wake('alice', {}, 'human')
      await until(() => pane(ctx, 'alice').includes('received: hello from alice'))
      const plain = getDb().prepare(`SELECT detail FROM audit WHERE action = 'wake' ORDER BY id DESC LIMIT 1`).get() as { detail: string }
      expect(JSON.parse(plain.detail).promptOverride).toBeUndefined()
      await hibernate('alice', 'human')
    })
  }, 40_000)

  it('restart passes a prompt override and directory to the wake', async () => {
    await withServer(async (ctx) => {
      const { dir } = await mkAgent(ctx, 'alice', { startPrompt: 'hello from ${agentName}' })
      await wake('alice', {}, 'human')
      await until(() => pane(ctx, 'alice').includes('received: hello from alice'))
      const other = fs.mkdtempSync(path.join(ctx.home, 'task-dir-'))
      const r = await restart('alice', 'scheduler', { prompt: 'restarted for the task', workingDirectory: other })
      expect(r.data).toMatchObject({ status: 'online' })
      await until(() => pane(ctx, 'alice').includes('received: restarted for the task'))
      await new Promise((r) => setTimeout(r, 1500))
      expect(pane(ctx, 'alice')).not.toContain('hello from') // a fresh session: only the task prompt
      expect(ctx.tmux(['display-message', '-p', '-t', '=alice:', '#{pane_current_path}']).trim()).toBe(fs.realpathSync(other))
      expect(getAgent('alice')?.workingDirectory).toBe(dir)
      await hibernate('alice', 'human')
    })
  }, 40_000)

  it('the wake route ignores a prompt in the request body (overrides are server-internal)', async () => {
    await withServer(async (ctx) => {
      await mkAgent(ctx, 'alice', { startPrompt: 'hello from ${agentName}' })
      const r = await ctx.operatorFetch('/api/agents/alice/wake', { method: 'POST', body: JSON.stringify({ prompt: 'injected prompt' }) })
      expect(r.status).toBe(200)
      await until(() => pane(ctx, 'alice').includes('received: hello from alice'))
      expect(pane(ctx, 'alice')).not.toContain('injected prompt')
      await hibernate('alice', 'human')
    })
  }, 30_000)

  it('two overlapping wakes produce one session', async () => {
    await withServer(async (ctx) => {
      await mkAgent(ctx)
      const [a, b] = await Promise.all([wake('alice', {}, 'human'), wake('alice', {}, 'human')])
      expect([a.data, b.data].filter((d) => (d as { alreadyRunning?: boolean }).alreadyRunning)).toHaveLength(1)
      expect(sessions(ctx)).toEqual(['alice'])
      expect(tokens.size).toBe(1)
      await hibernate('alice', 'human')
    })
  }, 30_000)

  it('restart gives a fresh token and session', async () => {
    await withServer(async (ctx) => {
      const { agent } = await mkAgent(ctx)
      const w = await wake('alice', {}, 'human')
      const r = await restart('alice', 'human')
      expect(r.data).toMatchObject({ status: 'online' })
      expect((r.data as { sessionId: string }).sessionId).not.toBe((w.data as { sessionId: string }).sessionId)
      expect([...tokens.values()].map((t) => t.agentId)).toEqual([agent.id])
      await hibernate('alice', 'human')
    })
  }, 30_000)

  it('a CLI that fails at launch is reported as exited, with the token revoked', async () => {
    await withServer(async (ctx) => {
      const { agent } = await mkAgent(ctx, 'alice', { cliArgs: '--no-such-node-flag' })
      const w = await wake('alice', {}, 'human')
      expect(w.status).toBe(500)
      expect(getStatus(agent.id)).toBe('exited')
      expect(hasToken(agent.id)).toBe(false)
      await hibernate('alice', 'human')
    })
  }, 30_000)
})
