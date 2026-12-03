import { describe, it, expect, beforeEach } from 'vitest'
import http, { type IncomingMessage } from 'http'
import { createAuthenticator, principalAddress, isAllowedHost, isAllowedOrigin } from '@lib/auth'
import { operatorCookieValue } from '@lib/operator-auth'
import { issueToken, revokeAgent } from '@lib/tokens'
import { resetStateForTests } from '@lib/state'
import { sendJson } from '../server/http'
import { withServer, type HarnessContext } from './helpers/harness'

const KEY = 'test-operator-key'
const COOKIE = `sf_op=${operatorCookieValue(KEY)}`
const auth = createAuthenticator(KEY)
const req = (headers: Record<string, string>) => ({ headers }) as unknown as IncomingMessage

beforeEach(() => resetStateForTests())

describe('authenticate', () => {
  it('resolves a live Bearer token to its agent', () => {
    const t = issueToken('agent-1', 'sess-1')
    expect(auth.authenticate(req({ authorization: `Bearer ${t}` }))).toEqual({ kind: 'agent', agentId: 'agent-1', sessionId: 'sess-1' })
  })

  it('rejects malformed Authorization headers', () => {
    const t = issueToken('agent-1', 'sess-1')
    for (const h of ['Bearer', `Basic ${t}`, `Bearer ${t} extra`, `bearer${t}`, '', `Bearer ${t}!`]) {
      expect(auth.authenticate(req({ authorization: h }))).toBeNull()
    }
  })

  it('rejects a revoked token', () => {
    const t = issueToken('agent-1', 'sess-1')
    revokeAgent('agent-1')
    expect(auth.authenticate(req({ authorization: `Bearer ${t}` }))).toBeNull()
  })

  it('accepts the right operator cookie and rejects a wrong one', () => {
    expect(auth.authenticate(req({ cookie: `a=b; ${COOKIE}; c=d` }))).toEqual({ kind: 'operator' })
    expect(auth.authenticate(req({ cookie: 'sf_op=wrong' }))).toBeNull()
    expect(auth.authenticate(req({ cookie: `sf_op=${operatorCookieValue('other-key')}` }))).toBeNull()
    expect(auth.authenticate(req({ cookie: `x_sf_op=${operatorCookieValue(KEY)}` }))).toBeNull()
    expect(auth.authenticate(req({}))).toBeNull()
  })

  it('does not fall back to the cookie when a Bearer token is invalid', () => {
    expect(auth.authenticate(req({ authorization: 'Bearer nope', cookie: COOKIE }))).toBeNull()
  })

  it('a valid Bearer wins over the operator cookie (an agent is never promoted)', () => {
    const t = issueToken('agent-1', 'sess-1')
    expect(auth.authenticate(req({ authorization: `Bearer ${t}`, cookie: COOKIE }))?.kind).toBe('agent')
  })
})

describe('principalAddress / host / origin', () => {
  it('maps the operator to human and an agent to its name', () => {
    const names = (id: string) => ({ 'agent-1': 'alice' })[id]
    expect(principalAddress({ kind: 'operator' }, names)).toBe('human')
    expect(principalAddress({ kind: 'agent', agentId: 'agent-1', sessionId: 's' }, names)).toBe('alice')
    expect(principalAddress({ kind: 'agent', agentId: 'gone', sessionId: 's' }, names)).toBeNull()
  })

  it('accepts only our loopback Host', () => {
    expect(isAllowedHost('127.0.0.1:24000', 24000)).toBe(true)
    expect(isAllowedHost('localhost:24000', 24000)).toBe(true)
    for (const h of ['evil.example', 'evil.example:24000', '127.0.0.1:5173', '127.0.0.1', undefined]) {
      expect(isAllowedHost(h, 24000)).toBe(false)
    }
  })

  it('accepts our origin, and the Vite dev origin outside production', () => {
    const saved = process.env.NODE_ENV
    try {
      expect(isAllowedOrigin('http://127.0.0.1:24000', 24000)).toBe(true)
      expect(isAllowedOrigin('http://evil.example', 24000)).toBe(false)
      expect(isAllowedOrigin(undefined, 24000)).toBe(false)
      process.env.NODE_ENV = 'development'
      expect(isAllowedOrigin('http://localhost:5173', 24000)).toBe(true)
      process.env.NODE_ENV = 'production'
      expect(isAllowedOrigin('http://localhost:5173', 24000)).toBe(false)
      expect(isAllowedOrigin('http://localhost:24000', 24000)).toBe(true)
    } finally {
      process.env.NODE_ENV = saved
    }
  })
})

/** Raw request, so the Host header can be set freely. */
function rawGet(url: string, path: string, headers: Record<string, string>): Promise<number> {
  const u = new URL(url)
  return new Promise((resolve, reject) => {
    http
      .request({ host: u.hostname, port: u.port, path, headers }, (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      .on('error', reject)
      .end()
  })
}

const testRoutes = {
  configureRouter: (r: HarnessContext['server']['router']) => {
    r.addRoute({ method: 'GET', path: '/api/t/any', auth: 'any', handler: ({ res, principal }) => sendJson(res, 200, principal) })
    r.addRoute({ method: 'GET', path: '/api/t/op', handler: ({ res, principal }) => sendJson(res, 200, principal) })
    r.addRoute({ method: 'POST', path: '/api/t/op', handler: ({ res }) => sendJson(res, 200, { ok: true }) })
  },
}

describe('server enforcement', () => {
  it('answers 421 for a foreign Host header, on API and static paths alike', async () => {
    await withServer(async (ctx) => {
      expect(await rawGet(ctx.url, '/login', { host: 'evil.example' })).toBe(421)
      expect(await rawGet(ctx.url, '/', { host: `evil.example:${ctx.server.port}` })).toBe(421)
      expect(await rawGet(ctx.url, '/login', { host: `localhost:${ctx.server.port}` })).toBe(401)
    })
  })

  it('enforces any/operator levels: 401 anonymous, 403 agent on operator routes', async () => {
    await withServer(async (ctx) => {
      const t = issueToken('agent-1', 'sess-1')
      expect((await ctx.anonFetch('/api/t/any')).status).toBe(401)
      expect(await (await ctx.agentFetch(t, '/api/t/any')).json()).toEqual({ kind: 'agent', agentId: 'agent-1', sessionId: 'sess-1' })
      expect(await (await ctx.operatorFetch('/api/t/any')).json()).toEqual({ kind: 'operator' })
      expect((await ctx.anonFetch('/api/t/op')).status).toBe(401)
      expect((await ctx.agentFetch(t, '/api/t/op')).status).toBe(403)
      expect((await ctx.operatorFetch('/api/t/op')).status).toBe(200)
    }, testRoutes)
  })

  it('rejects a state-changing request from a foreign browser Origin', async () => {
    await withServer(async (ctx) => {
      expect((await ctx.operatorFetch('/api/t/op', { method: 'POST', headers: { Origin: 'http://evil.example' } })).status).toBe(403)
      expect((await ctx.operatorFetch('/api/t/op', { method: 'POST', headers: { Origin: 'http://127.0.0.1:8080' } })).status).toBe(403)
      expect((await ctx.operatorFetch('/api/t/op', { method: 'POST', headers: { Origin: ctx.url } })).status).toBe(200)
      expect((await ctx.operatorFetch('/api/t/op', { method: 'POST' })).status).toBe(200)
    }, testRoutes)
  })
})

describe('route-table guard', () => {
  it('every non-public route rejects anonymous callers, and every operator route rejects agents', async () => {
    await withServer(async (ctx) => {
      const routes = ctx.server.router.listRoutes()
      expect(routes.some((r) => r.path === '/login' && r.auth === 'public')).toBe(true)
      const token = issueToken('guard-agent', 'guard-session')
      for (const r of routes) {
        expect(['public', 'any', 'operator']).toContain(r.auth)
        if (r.auth === 'public') continue
        const p = r.path.replace(/:[^/]+/g, 'x')
        const init = { method: r.method }
        expect((await ctx.anonFetch(p, init)).status, `${r.method} ${r.path} anonymous`).toBe(401)
        if (r.auth === 'operator') {
          expect((await ctx.agentFetch(token, p, init)).status, `${r.method} ${r.path} as agent`).toBe(403)
        }
      }
    })
  })
})
