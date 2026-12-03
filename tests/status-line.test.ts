/**
 * Live status from agents' status lines: POST /api/status, the in-memory
 * store, and bin/spinflip-statusline.mjs in both modes (Claude/Cursor command,
 * Codex MCP provider), end to end against a real server.
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { execFileSync, spawn } from 'child_process'
import { withServer, type HarnessContext } from './helpers/harness'
import { getConfig } from '@lib/config'
import { sanitizeReport } from '@lib/live-status'
import { wake, hibernate } from '@lib/lifecycle'
import { footerParts, fromClaudeStyle, fromCodex } from '../bin/spinflip-statusline.mjs'
import type { AgentView, StatusReply } from '@shared/types'

const SCRIPT = path.join(getConfig().repoRoot, 'bin', 'spinflip-statusline.mjs')
const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

async function mkAgent(ctx: HarnessContext, name: string, provider = 'claude'): Promise<AgentView> {
  const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
  const r = await ctx.operatorFetch('/api/agents', post({ name, provider, workingDirectory: dir }))
  expect(r.status).toBe(201)
  return r.json()
}
const view = async (ctx: HarnessContext, name: string): Promise<AgentView> => (await ctx.operatorFetch(`/api/agents/${name}`)).json()

async function until(fn: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const end = Date.now() + ms
  while (!(await fn())) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 100))
  }
}

/** Run the script in command mode with `payload` on stdin. */
function runCommand(payload: unknown, env: Record<string, string | undefined>): Promise<{ out: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT], { env: { PATH: process.env.PATH, ...env } })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.on('close', (code) => resolve({ out, code }))
    child.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload))
  })
}

describe('sanitizeReport', () => {
  it('keeps known fields, clamps numbers, strips control characters, drops the rest', () => {
    expect(
      sanitizeReport({ model: 'Opus\u001b[31m 5\n', contextPct: 140, contextSize: -5, usedTokens: 'x', costUsd: 1.25, runState: 'working', token: 'secret' }),
    ).toEqual({ model: 'Opus[31m 5', contextPct: 100, contextSize: 0, costUsd: 1.25 })
    expect(sanitizeReport({ model: '   ' })).toEqual({})
    expect(sanitizeReport(null)).toEqual({})
    expect(sanitizeReport({ model: 'm'.repeat(500) }).model).toHaveLength(100)
  })
})

describe('payload mapping', () => {
  it('reads the Claude/Cursor statusLine payload', () => {
    expect(
      fromClaudeStyle({
        model: { id: 'x', display_name: 'Opus 5.5' },
        context_window: { used_percentage: 41.5, context_window_size: 200000, total_input_tokens: 83000 },
        cost: { total_cost_usd: 0.42 },
      }),
    ).toEqual({
      model: 'Opus 5.5',
      contextPct: 41.5,
      contextSize: 200000,
      usedTokens: 83000,
      costUsd: 0.42,
    })
    // Cursor before the first turn: context fields are null.
    expect(fromClaudeStyle({ model: { id: 'auto', display_name: 'Auto' }, context_window: { used_percentage: null } })).toEqual({
      model: 'Auto',
      contextPct: undefined,
      contextSize: undefined,
      usedTokens: undefined,
      costUsd: undefined,
    })
  })

  it('reads the Codex statusline snapshot', () => {
    expect(
      fromCodex({
        thread: {
          agent: { state: 'working' },
          model: { display_name: 'GPT-6.2-Sol' },
          usage: { context: { used_percentage: 12, context_window_size: 400000, used_tokens: 48000 }, cost: { total_cost_usd: 0.1 } },
        },
      }),
    ).toEqual({
      model: 'GPT-6.2-Sol',
      contextPct: 12,
      contextSize: 400000,
      usedTokens: 48000,
      costUsd: 0.1,
    })
  })
})

describe('POST /api/status', () => {
  it('stores what an agent reports, shows it on the agent view, and replies with unread and team', async () => {
    await withServer(async (ctx) => {
      const a = await mkAgent(ctx, 'alice')
      await ctx.operatorFetch('/api/teams', post({ name: 'dev', agentIds: [a.id] }))
      await ctx.operatorFetch('/api/messages', post({ to: 'alice', subject: 'hi', body: 'x' }))
      expect((await view(ctx, 'alice')).live).toBeNull()
      const t = ctx.liveAgentToken(a.id, a.name)
      const r = await ctx.agentFetch(t, '/api/status', post({ model: 'Opus 5.5', contextPct: 41, runState: 'nope' }))
      expect(r.status).toBe(200)
      expect((await r.json()) as StatusReply).toEqual({ unread: 1, team: 'dev' })
      const live = (await view(ctx, 'alice')).live
      expect(live).toMatchObject({ model: 'Opus 5.5', contextPct: 41 })
      expect(live).not.toHaveProperty('runState')
      expect(Date.parse(live!.updatedAt)).toBeGreaterThan(0)
      // With a role: the reply carries it and the footer shows it after the team.
      await ctx.operatorFetch('/api/teams/dev', { method: 'PATCH', body: JSON.stringify({ roles: { alice: 'Backend' } }) })
      const withRole = (await (await ctx.agentFetch(t, '/api/status', post({}))).json()) as StatusReply
      expect(withRole).toEqual({ unread: 1, team: 'dev', role: 'Backend' })
      expect((await view(ctx, 'alice')).role).toBe('Backend')
      process.env.SPINFLIP_AGENT = 'alice'
      try {
        expect(footerParts({ contextPct: 41 }, withRole).join(' | ')).toBe('alice | dev (Backend) | ctx 41% | 1 unread')
      } finally {
        delete process.env.SPINFLIP_AGENT
      }
    })
  })

  it('refuses the operator, anonymous callers and bad JSON', async () => {
    await withServer(async (ctx) => {
      const a = await mkAgent(ctx, 'alice')
      expect((await ctx.operatorFetch('/api/status', post({ contextPct: 1 }))).status).toBe(403)
      expect((await fetch(ctx.url + '/api/status', post({ contextPct: 1 }))).status).toBe(401)
      const t = ctx.liveAgentToken(a.id, a.name)
      expect((await ctx.agentFetch(t, '/api/status', { method: 'POST', body: '{nope' })).status).toBe(400)
    })
  })

  it('shows nothing once the session is gone', async () => {
    await withServer(async (ctx) => {
      const a = await mkAgent(ctx, 'alice')
      const t = ctx.liveAgentToken(a.id, a.name)
      await ctx.agentFetch(t, '/api/status', post({ contextPct: 50 }))
      expect((await view(ctx, 'alice')).live).not.toBeNull()
      ctx.tmux(['kill-session', '-t', '=alice'])
      await until(async () => (await view(ctx, 'alice')).status === 'hibernated', 15_000)
      expect((await view(ctx, 'alice')).live).toBeNull()
    })
  }, 30_000)
})

describe('bin/spinflip-statusline.mjs', () => {
  it('command mode (Claude, Cursor): reports, then prints the footer line', async () => {
    await withServer(async (ctx) => {
      const a = await mkAgent(ctx, 'alice')
      await ctx.operatorFetch('/api/teams', post({ name: 'dev', agentIds: [a.id] }))
      await ctx.operatorFetch('/api/messages', post({ to: 'alice', subject: 'hi', body: 'x' }))
      const t = ctx.liveAgentToken(a.id, a.name)
      const { out, code } = await runCommand(
        { model: { display_name: 'Opus 5.5' }, context_window: { used_percentage: 41.4, context_window_size: 200000 } },
        { SPINFLIP_URL: ctx.url, SPINFLIP_TOKEN: t, SPINFLIP_AGENT: 'alice' },
      )
      expect(code).toBe(0)
      expect(out).toBe('alice | dev | ctx 41% | 1 unread\n')
      expect((await view(ctx, 'alice')).live).toMatchObject({ model: 'Opus 5.5', contextPct: 41.4, contextSize: 200000 })
    })
  })

  it('command mode never fails the CLI: no token, a dead server, or junk input still print a line', async () => {
    expect(await runCommand({ context_window: { used_percentage: 7 } }, {})).toEqual({ out: 'ctx 7%\n', code: 0 })
    expect(await runCommand('not json', { SPINFLIP_URL: 'http://127.0.0.1:9', SPINFLIP_TOKEN: 'x', SPINFLIP_AGENT: 'bob' })).toEqual({ out: 'bob\n', code: 0 })
  })

  it('Codex mode: an MCP status-line provider that reports and renders the footer', async () => {
    await withServer(async (ctx) => {
      const a = await mkAgent(ctx, 'alice')
      const t = ctx.liveAgentToken(a.id, a.name)
      const child = spawn(process.execPath, [SCRIPT, '--codex'], {
        env: { PATH: process.env.PATH, SPINFLIP_URL: ctx.url, SPINFLIP_TOKEN: t, SPINFLIP_AGENT: 'alice' },
      })
      const replies: Record<number, any> = {}
      let buf = ''
      child.stdout.on('data', (d) => {
        buf += d
        let nl
        while ((nl = buf.indexOf('\n')) >= 0) {
          const msg = JSON.parse(buf.slice(0, nl))
          buf = buf.slice(nl + 1)
          replies[msg.id] = msg
        }
      })
      const call = async (id: number, method: string, params?: unknown) => {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
        await until(() => !!replies[id], 3000)
        return replies[id]
      }
      try {
        expect((await call(1, 'initialize', { protocolVersion: '2025-06-18' })).result.serverInfo.name).toBe('spinflip-status')
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
        const tools = (await call(2, 'tools/list')).result.tools
        expect(tools).toHaveLength(1)
        expect(tools[0]._meta['openai/ui'].entrypoints).toEqual([{ type: 'statusline', resourceUri: 'ui://spinflip/footer' }])
        const state = { thread: { agent: { state: 'working' }, model: { display_name: 'GPT-6.2-Sol' }, usage: { context: { used_percentage: 12 } } } }
        const read = await call(3, 'resources/read', { uri: 'ui://spinflip/footer', _meta: { 'com.openai/codex-statusline-state': state } })
        const tree = JSON.parse(read.result.contents[0].text)
        const texts = JSON.stringify(tree)
        // The same line as the command mode: the parts in order with `|` between them.
        const line = tree.children.map((c: { children: string[] }) => c.children[0]).join(' ')
        expect(line).toMatch(/^alice \| (dev \| )?ctx 12%( \| \d+ unread)?$/)
        expect(texts).not.toContain('GPT-6.2-Sol')
        // The report goes out in the background; the server gets it.
        await until(async () => (await view(ctx, 'alice')).live?.contextPct === 12, 3000)
        expect((await view(ctx, 'alice')).live).toMatchObject({ model: 'GPT-6.2-Sol', contextPct: 12 })
        expect((await call(4, 'resources/read', { uri: 'ui://other' })).error.code).toBe(-32602)
        expect((await call(5, 'no/such')).error.code).toBe(-32601)
      } finally {
        child.kill()
      }
    })
  })
})

describe.skipIf(!hasTmux)('status line inside a real session (fake provider)', () => {
  it('a session reports with its own token; hibernate clears it and a new wake starts empty', async () => {
    await withServer(async (ctx) => {
      await mkAgent(ctx, 'alice', 'fake')
      expect((await wake('alice', {}, 'human')).data).toMatchObject({ status: 'online' })
      const payload = JSON.stringify({ model: { display_name: 'Fake 1' }, context_window: { used_percentage: 63 } })
      ctx.tmux(['send-keys', '-t', '=alice:', '-l', `!echo '${payload}' | node '${SCRIPT}'`])
      ctx.tmux(['send-keys', '-t', '=alice:', 'Enter'])
      await until(async () => (await view(ctx, 'alice')).live?.contextPct === 63)
      // The script reports first and prints after, so wait for the line separately.
      await until(() => ctx.tmux(['capture-pane', '-p', '-t', '=alice:']).includes('alice | ctx 63% | 0 unread'))
      await hibernate('alice', 'human')
      expect((await view(ctx, 'alice')).live).toBeNull()
      expect((await wake('alice', {}, 'human')).data).toMatchObject({ status: 'online' })
      expect((await view(ctx, 'alice')).live).toBeNull()
      await hibernate('alice', 'human')
    })
  }, 60_000)
})
