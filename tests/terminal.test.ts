/**
 * /term WebSocket bridge against real tmux, on this test worker's private
 * socket. Skipped when tmux isn't installed.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFileSync } from 'child_process'
import os from 'os'
import WebSocket from 'ws'
import { startServer, type RunningServer } from '../server/index'
import { stripTmuxTeardown } from '../server/terminal'
import { tmux } from '@lib/tmux'
import { TmuxRuntime } from '@lib/agent-runtime'
import { getConfig } from '@lib/config'
import { ensureOperatorKey, operatorCookieValue } from '@lib/operator-auth'
import { issueToken } from '@lib/tokens'

const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

let running: RunningServer
const rt = new TmuxRuntime()

interface Client {
  ws: WebSocket
  output: () => string
  sawHistoryComplete: () => boolean
  closed: Promise<number>
}

const operatorHeaders = () => ({
  Cookie: `sf_op=${operatorCookieValue(ensureOperatorKey(getConfig().operatorKeyFile))}`,
  Origin: running.url,
})

function connect(agent: string, headers: Record<string, string> = operatorHeaders()): Client {
  const ws = new WebSocket(`${running.url.replace('http', 'ws')}/term?agent=${encodeURIComponent(agent)}&cols=100&rows=30`, { headers })
  let out = ''
  let history = false
  ws.on('message', (d) => {
    const s = d.toString()
    if (s === JSON.stringify({ type: 'history-complete' })) history = true
    else out += s
  })
  const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)))
  ws.on('error', () => {})
  return { ws, output: () => out, sawHistoryComplete: () => history, closed }
}

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition')
    await new Promise((r) => setTimeout(r, 25))
  }
}

beforeAll(async () => {
  if (!hasTmux) return
  running = await startServer({ port: 0 })
  await rt.createSession('termtest', os.tmpdir(), {})
  await rt.sendText('termtest', 'echo PRE_EXISTING_LINE', { enter: true })
})

afterAll(async () => {
  if (!hasTmux) return
  await running.close()
  await tmux(['kill-server']).catch(() => {})
})

describe.skipIf(!hasTmux)('/term bridge', () => {
  it('sends scrollback, then history-complete, and echoes typed input', async () => {
    const c = connect('termtest')
    await until(() => c.sawHistoryComplete())
    expect(c.output()).toContain('PRE_EXISTING_LINE')
    c.ws.send('echo TYPED_$((40+2))\r')
    await until(() => c.output().includes('TYPED_42'))
    c.ws.close()
  })

  it('shares one PTY between clients of the same agent', async () => {
    const a = connect('termtest')
    const b = connect('termtest')
    await until(() => a.sawHistoryComplete() && b.sawHistoryComplete())
    a.ws.send('echo SHARED_$((6*7))\r')
    await until(() => b.output().includes('SHARED_42'))
    a.ws.close()
    b.ws.close()
  })

  it('closes with 1008 for an invalid agent name', async () => {
    const c = connect('Bad_Name!')
    expect(await c.closed).toBe(1008)
  })

  it('reports an error for an agent with no session, closing with 4004 (no retry)', async () => {
    const c = connect('nosuchagent')
    await until(() => c.output().includes('"type":"error"'))
    expect(await c.closed).toBe(4004)
  })

  it('accepts the operator cookie with our Origin', async () => {
    const c = connect('termtest')
    await until(() => c.sawHistoryComplete())
    c.ws.close()
  })

  /** Resolves with the HTTP status of a refused upgrade, or 101 if it opened. */
  function upgradeStatus(headers: Record<string, string>): Promise<number> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`${running.url.replace('http', 'ws')}/term?agent=termtest`, { headers })
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
      ws.on('open', () => {
        ws.close()
        resolve(101)
      })
      ws.on('error', () => {})
    })
  }

  it('refuses a client with no cookie (401)', async () => {
    expect(await upgradeStatus({ Origin: running.url })).toBe(401)
  })

  it('refuses an agent Bearer token, even with our Origin (403)', async () => {
    const token = issueToken('agent-1', 'sess-1')
    expect(await upgradeStatus({ Origin: running.url, Authorization: `Bearer ${token}` })).toBe(403)
  })

  it('refuses the operator cookie from a foreign or missing Origin (403)', async () => {
    const { Cookie } = operatorHeaders()
    expect(await upgradeStatus({ Cookie, Origin: 'http://evil.example' })).toBe(403)
    expect(await upgradeStatus({ Cookie })).toBe(403)
  })

  it('refuses a foreign Host header (403)', async () => {
    expect(await upgradeStatus({ ...operatorHeaders(), Host: 'evil.example' })).toBe(403)
  })
})

describe('stripTmuxTeardown', () => {
  // Bytes a tmux 3.x client sends when its session is killed (captured from a real attach).
  const teardown =
    '\u001b[1;10r\u001b(B\u001b[m\u001b[?1l\u001b>\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004l\u001b[?7727l\u001b[?1004l\u001b[?1049l\u001b[23;0;0t[exited]\r\n'
  it('drops the whole teardown (screen clear, mode resets, [exited])', () => {
    expect(stripTmuxTeardown(teardown)).toBe('')
  })
  it('keeps output that arrives in the same chunk before the teardown', () => {
    expect(stripTmuxTeardown('last line\r\n\u001b[1mbold\u001b[m' + teardown)).toBe('last line\r\n\u001b[1mbold')
  })
  it('leaves ordinary output alone', () => {
    const out = '\u001b[H\u001b[2Jhello \u001b[31mred\u001b[m\r\n'
    expect(stripTmuxTeardown(out)).toBe(out)
  })
})
