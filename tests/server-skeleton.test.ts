import { describe, it, expect, afterEach } from 'vitest'
import net from 'net'
import { startServer, type RunningServer } from '../server/index'

let running: RunningServer | null = null

afterEach(async () => {
  await running?.close()
  running = null
})

function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer()
    probe.once('error', () => resolve(false))
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)))
  })
}

describe('server skeleton', () => {
  it('routes /login to the router (public: a missing key is 401, not 404)', async () => {
    running = await startServer({ port: 0 })
    const res = await fetch(`${running.url}/login`)
    expect(res.status).toBe(401)
  })

  it('returns 404 JSON for an unknown API path', async () => {
    running = await startServer({ port: 0 })
    const res = await fetch(`${running.url}/api/nope`)
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('not_found')
  })

  it('returns 405 for a known path with the wrong method', async () => {
    running = await startServer({ port: 0 })
    const res = await fetch(`${running.url}/login`, { method: 'POST' })
    expect(res.status).toBe(405)
  })

  it('returns 500 without leaking a stack trace when a handler throws', async () => {
    running = await startServer({
      port: 0,
      configureRouter: (router) =>
        router.addRoute({
          method: 'GET',
          path: '/api/boom',
          auth: 'public',
          handler: () => {
            throw new Error('secret internal detail')
          },
        }),
    })
    const res = await fetch(`${running.url}/api/boom`)
    expect(res.status).toBe(500)
    const text = await res.text()
    expect(text).not.toMatch(/secret internal detail|at .*\.ts/)
    expect(JSON.parse(text).error.code).toBe('internal_error')
  })

  it('binds to 127.0.0.1 and frees the port on close', async () => {
    running = await startServer({ port: 0 })
    expect(running.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    const port = running.port
    expect(await portIsFree(port)).toBe(false)
    await running.close()
    running = null
    expect(await portIsFree(port)).toBe(true)
  })

  it('rejects WebSocket upgrades on paths other than /term', async () => {
    running = await startServer({ port: 0 })
    const { default: WebSocket } = await import('ws')
    const ws = new WebSocket(`${running.url.replace('http', 'ws')}/other`)
    const outcome = await new Promise<string>((resolve) => {
      ws.on('open', () => resolve('open'))
      ws.on('error', () => resolve('error'))
    })
    expect(outcome).toBe('error')
  })
})
