#!/usr/bin/env node
// SpinFlip status line for agent sessions. Plain Node ESM, no dependencies, no
// repo imports. It reports the CLI's model, context use and run state to the
// SpinFlip server (with the session's own SPINFLIP_TOKEN) and prints a short
// footer line. Two modes:
//
//   spinflip-statusline.mjs          Claude Code / Cursor statusLine command: one JSON
//                                    snapshot on stdin, one line on stdout, then exit.
//   spinflip-statusline.mjs --codex  Codex status-line provider: a newline-delimited
//                                    MCP server on stdio that Codex polls about once a second.
//
// It never fails the CLI: without a token, or if the server is down, it still
// prints a line (just without the unread count).

import { pathToFileURL } from 'node:url'

const URI = 'ui://spinflip/footer'
const POST_TIMEOUT_MS = 800
/** Codex: report again even if nothing changed, so the unread count stays fresh. */
const CODEX_REFRESH_MS = 10_000

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 100) : undefined)

/** The fields SpinFlip keeps, from a Claude Code or Cursor statusLine payload. */
export function fromClaudeStyle(p) {
  const cw = p?.context_window ?? {}
  return {
    model: str(p?.model?.display_name) ?? str(p?.model?.id),
    contextPct: num(cw.used_percentage),
    contextSize: num(cw.context_window_size),
    usedTokens: num(cw.total_input_tokens),
    costUsd: num(p?.cost?.total_cost_usd),
  }
}

/** The fields SpinFlip keeps, from a Codex statusline snapshot. */
export function fromCodex(state) {
  const t = state?.thread ?? {}
  const ctx = t.usage?.context ?? {}
  return {
    model: str(t.model?.display_name) ?? str(t.model?.id),
    contextPct: num(ctx.used_percentage),
    contextSize: num(ctx.context_window_size),
    usedTokens: num(ctx.used_tokens),
    costUsd: num(t.usage?.cost?.total_cost_usd),
  }
}

/** POST the report; resolves to the server's reply ({ unread, teams }) or null. */
async function report(fields) {
  const { SPINFLIP_URL: url, SPINFLIP_TOKEN: token } = process.env
  if (!url || !token) return null
  const body = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined))
  try {
    const res = await fetch(url.replace(/\/+$/, '') + '/api/status', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    })
    return res.ok ? await res.json() : null
  } catch {
    return null
  }
}

/** Between footer parts. */
export const SEPARATOR = ' | '

/**
 * The footer parts: `alice | dev (Backend) | ctx 41% | 2 unread`, the role in brackets after the team. A part with no value is
 * left out: no team, no context figure yet (before the first reply), or no
 * unread count (server unreachable). An agent is in at most one team.
 */
export function footerParts(fields, reply) {
  const parts = []
  if (process.env.SPINFLIP_AGENT) parts.push(process.env.SPINFLIP_AGENT)
  if (reply?.team) parts.push(reply.role ? `${reply.team} (${reply.role})` : reply.team)
  if (fields.contextPct !== undefined) parts.push(`ctx ${Math.round(fields.contextPct)}%`)
  if (typeof reply?.unread === 'number') parts.push(`${reply.unread} unread`)
  return parts
}

async function commandMode() {
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  let payload = {}
  try {
    payload = JSON.parse(input)
  } catch {
    // Print a line anyway.
  }
  const fields = fromClaudeStyle(payload)
  const reply = await report(fields)
  process.stdout.write(footerParts(fields, reply).join(SEPARATOR) + '\n')
}

function codexMode() {
  let lastSent = ''
  let lastSentAt = 0
  let reply = null
  const TOOL = {
    name: 'statusline',
    title: 'SpinFlip',
    description: 'SpinFlip footer for this agent session (status line only; nothing to call).',
    inputSchema: { type: 'object', properties: {} },
    _meta: { 'openai/ui': { entrypoints: [{ type: 'statusline', resourceUri: URI }] } },
  }
  const render = (fields) => {
    const key = JSON.stringify(fields)
    // Codex allows one second per read: report in the background, render from the last reply.
    if (key !== lastSent || Date.now() - lastSentAt > CODEX_REFRESH_MS) {
      lastSent = key
      lastSentAt = Date.now()
      report(fields).then((r) => {
        if (r) reply = r
      })
    }
    // Same text as the command mode; the row's gap of 1 puts the spaces around each `|`.
    const children = []
    footerParts(fields, reply).forEach((part, i) => {
      if (i > 0) children.push({ type: 'text', props: { color: 'status-metadata' }, children: ['|'] })
      children.push({ type: 'text', props: { color: i === 0 ? 'accent' : 'status-metadata' }, children: [part] })
    })
    return { type: 'row', props: { gap: 1, wrap: 'nowrap' }, children }
  }
  const respond = (method, params) => {
    switch (method) {
      case 'initialize':
        return {
          protocolVersion: params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: 'spinflip-status', version: '1.0' },
        }
      case 'ping':
        return {}
      case 'tools/list':
        return { tools: [TOOL] }
      case 'tools/call':
        if (params?.name !== TOOL.name) throw Object.assign(new Error('Unknown tool'), { code: -32602 })
        return { content: [{ type: 'text', text: 'This is the SpinFlip status line; there is nothing to do.' }] }
      case 'resources/list':
        return { resources: [{ name: 'footer', uri: URI, mimeType: 'application/json' }] }
      case 'resources/templates/list':
        return { resourceTemplates: [] }
      case 'resources/read': {
        if (params?.uri !== URI) throw Object.assign(new Error('Unknown resource'), { code: -32602 })
        const state = params?._meta?.['com.openai/codex-statusline-state'] ?? {}
        return { contents: [{ uri: URI, mimeType: 'application/json', text: JSON.stringify(render(fromCodex(state))) }] }
      }
      default:
        throw Object.assign(new Error('Method not found'), { code: -32601 })
    }
  }
  let buf = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buf += chunk
    let nl
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      let req
      try {
        req = JSON.parse(line)
      } catch {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n')
        continue
      }
      if (!req || typeof req.method !== 'string' || !('id' in req)) continue // notifications
      const reply = { jsonrpc: '2.0', id: req.id }
      try {
        reply.result = respond(req.method, req.params)
      } catch (err) {
        reply.error = { code: err.code ?? -32603, message: err.message }
      }
      process.stdout.write(JSON.stringify(reply) + '\n')
    }
  })
  process.stdin.on('end', () => process.exit(0))
}

// Run only as a program (tests import the helpers above).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--codex') codexMode()
  else await commandMode()
}
