/**
 * withServer(fn): run `fn` against a real SpinFlip server with its own temp
 * SPINFLIP_HOME, its own tmux socket and the fake provider enabled; tear it
 * all down afterwards (server, tmux server + socket file, temp dir, in-memory
 * state, DB connection) and restore the environment.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'
import { execFileSync } from 'child_process'
import { startServer, type RunningServer, type StartServerOptions } from '../../server/index'
import { resetStateForTests, status } from '@lib/state'
import { issueToken } from '@lib/tokens'
import { closeDb } from '@lib/db'
import { resetDefinitionStoresForTests } from '@lib/definitions'
import { resetAuditRateLimitForTests } from '@lib/audit'
import { resetNotifications, setNotifyTimingForTests } from '@lib/notify'
import { ensureOperatorKey, operatorCookieValue, OPERATOR_COOKIE } from '@lib/operator-auth'
import { getConfig } from '@lib/config'

export interface HarnessContext {
  url: string
  server: RunningServer
  home: string
  tmuxSocket: string
  /** fetch as the operator: sends the `sf_op` login cookie. */
  operatorFetch(pathname: string, init?: RequestInit): Promise<Response>
  /** fetch as an agent, with `Authorization: Bearer <token>`. */
  agentFetch(token: string, pathname: string, init?: RequestInit): Promise<Response>
  /** The `sf_op` cookie header value (`sf_op=…`), e.g. for WebSocket clients. */
  operatorCookie: string
  /** fetch with no credentials at all. */
  anonFetch(pathname: string, init?: RequestInit): Promise<Response>
  /** Run tmux on this harness's socket; returns stdout. */
  tmux(args: string[]): string
  /**
   * A token for a REGISTERED agent, backed by a placeholder tmux session (running
   * `sleep`, so it isn't read as an exited CLI). Without a session the reconciler
   * would rightly revoke the token on its next tick. Also marks the agent online.
   */
  liveAgentToken(agentId: string, name: string): string
}

const ENV_KEYS = ['SPINFLIP_HOME', 'SPINFLIP_TMUX_SOCKET', 'SPINFLIP_ENABLE_FAKE_PROVIDER'] as const

function socketFile(name: string): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  return path.join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${uid}`, name)
}

export async function withServer<T>(fn: (ctx: HarnessContext) => Promise<T>, opts: Omit<StartServerOptions, 'port'> = {}): Promise<T> {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-harness-'))
  const tmuxSocket = `sf-test-${crypto.randomBytes(4).toString('hex')}`
  process.env.SPINFLIP_HOME = home
  process.env.SPINFLIP_TMUX_SOCKET = tmuxSocket
  process.env.SPINFLIP_ENABLE_FAKE_PROVIDER = '1'
  resetStateForTests()
  resetAuditRateLimitForTests()
  closeDb()

  let server: RunningServer | null = null
  try {
    server = await startServer({ ...opts, port: 0 })
    const url = server.url
    const operatorCookie = `${OPERATOR_COOKIE}=${operatorCookieValue(ensureOperatorKey(getConfig().operatorKeyFile))}`
    const withHeaders = (init: RequestInit | undefined, extra: Record<string, string>): RequestInit => ({
      ...init,
      headers: { ...(init?.headers as Record<string, string> | undefined), ...extra },
    })
    const ctx: HarnessContext = {
      url,
      server,
      home,
      tmuxSocket,
      operatorCookie,
      operatorFetch: (p, init) => fetch(url + p, withHeaders(init, { Cookie: operatorCookie })),
      agentFetch: (token, p, init) => fetch(url + p, withHeaders(init, { Authorization: `Bearer ${token}` })),
      anonFetch: (p, init) => fetch(url + p, init),
      tmux: (args) => execFileSync('tmux', ['-L', tmuxSocket, ...args], { encoding: 'utf8' }),
      liveAgentToken: (agentId, name) => {
        execFileSync('tmux', ['-L', tmuxSocket, 'new-session', '-d', '-s', name, 'sleep', '3600'])
        status.set(agentId, 'online') // as a successful wake would
        return issueToken(agentId, `${name}-session`)
      },
    }
    return await fn(ctx)
  } finally {
    await server?.close()
    try {
      execFileSync('tmux', ['-L', tmuxSocket, 'kill-server'], { stdio: 'ignore' })
    } catch {
      // no tmux server was started
    }
    fs.rmSync(socketFile(tmuxSocket), { force: true })
    resetNotifications()
    setNotifyTimingForTests(null)
    closeDb()
    resetStateForTests()
    resetDefinitionStoresForTests()
    fs.rmSync(home, { recursive: true, force: true })
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
}
