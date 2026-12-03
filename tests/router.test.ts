import { describe, it, expect } from 'vitest'
import http from 'http'
import { createRouter, allowAllAuthHook, type AuthHook } from '../server/router'
import { HttpError, sendJson } from '../server/http'

async function withRouterServer(setup: (router: ReturnType<typeof createRouter>) => void, fn: (url: string) => Promise<void>): Promise<void> {
  const router = createRouter()
  router.setAuthHook(allowAllAuthHook)
  setup(router)
  const server = http.createServer((req, res) => void router.handle(req, res))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const addr = server.address() as { port: number }
  try {
    await fn(`http://127.0.0.1:${addr.port}`)
  } finally {
    await new Promise<void>((r) => server.close(() => r()))
  }
}

describe('router', () => {
  it('defaults a route without an auth level to operator', () => {
    const router = createRouter()
    router.addRoute({ method: 'GET', path: '/api/x', handler: () => {} })
    router.addRoute({ method: 'GET', path: '/api/y', auth: 'public', handler: () => {} })
    expect(router.listRoutes()).toEqual([
      { method: 'GET', path: '/api/x', auth: 'operator' },
      { method: 'GET', path: '/api/y', auth: 'public' },
    ])
  })

  it('matches :param segments and decodes them', async () => {
    await withRouterServer(
      (r) =>
        r.addRoute({
          method: 'GET',
          path: '/api/agents/:id/wake',
          auth: 'public',
          handler: ({ res, params, query }) => sendJson(res, 200, { params, q: query.get('q') }),
        }),
      async (url) => {
        const res = await fetch(`${url}/api/agents/alice%20b/wake?q=1`)
        expect(await res.json()).toEqual({ params: { id: 'alice b' }, q: '1' })
        expect((await fetch(`${url}/api/agents/alice`)).status).toBe(404)
        expect((await fetch(`${url}/api/agents/alice/wake/extra`)).status).toBe(404)
      },
    )
  })

  it('maps HttpError to its status and code', async () => {
    await withRouterServer(
      (r) =>
        r.addRoute({
          method: 'GET',
          path: '/api/teapot',
          auth: 'public',
          handler: () => {
            throw new HttpError(418, 'teapot', 'short and stout')
          },
        }),
      async (url) => {
        const res = await fetch(`${url}/api/teapot`)
        expect(res.status).toBe(418)
        expect(await res.json()).toEqual({ error: { code: 'teapot', message: 'short and stout' } })
      },
    )
  })

  it('runs the auth hook with the route level before the handler', async () => {
    const seen: string[] = []
    const hook: AuthHook = (_req, level) => {
      seen.push(level)
      return level === 'operator' ? { ok: false, status: 401, code: 'unauthorized', message: 'no' } : { ok: true, principal: { kind: 'operator' } }
    }
    let handlerCalls = 0
    await withRouterServer(
      (r) => {
        r.setAuthHook(hook)
        r.addRoute({ method: 'GET', path: '/api/open', auth: 'any', handler: ({ res, principal }) => sendJson(res, 200, principal) })
        r.addRoute({
          method: 'GET',
          path: '/api/closed',
          handler: () => {
            handlerCalls++
          },
        })
      },
      async (url) => {
        expect(await (await fetch(`${url}/api/open`)).json()).toEqual({ kind: 'operator' })
        expect((await fetch(`${url}/api/closed`)).status).toBe(401)
      },
    )
    expect(seen).toEqual(['any', 'operator'])
    expect(handlerCalls).toBe(0)
  })

  it('fails closed (503) when no auth hook was installed', async () => {
    const router = createRouter()
    router.addRoute({ method: 'GET', path: '/api/x', auth: 'public', handler: ({ res }) => sendJson(res, 200, {}) })
    const server = http.createServer((req, res) => void router.handle(req, res))
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/x`)
      expect(res.status).toBe(503)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
})
