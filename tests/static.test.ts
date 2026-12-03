import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import net from 'net'
import { serveStatic } from '../server/static'

let tmp: string
let server: http.Server
let port: number

/** Raw request so the path reaches the server exactly as written (no client normalization). */
function rawGet(p: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(`GET ${p} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`)
    })
    let data = ''
    sock.on('data', (d) => (data += d.toString()))
    sock.on('end', () => {
      const status = parseInt(data.split(' ')[1], 10)
      resolve({ status, body: data.slice(data.indexOf('\r\n\r\n') + 4) })
    })
    sock.on('error', reject)
  })
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-static-'))
  const dist = path.join(tmp, 'dist')
  fs.mkdirSync(path.join(dist, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>APP</title>')
  fs.writeFileSync(path.join(dist, 'assets', 'app-123.js'), 'console.log(1)')
  fs.writeFileSync(path.join(tmp, 'secret.txt'), 'TOP-SECRET')
  server = http.createServer((req, res) => serveStatic(req, res, dist))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  port = (server.address() as net.AddressInfo).port
})

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()))
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('serveStatic', () => {
  it('serves files under the root with a content type and long cache for assets', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/assets/app-123.js`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch(/javascript/)
    expect(res.headers.get('cache-control')).toMatch(/immutable/)
  })

  it('falls back to index.html for unknown paths (SPA routing)', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/teams/abc`)
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('<title>APP</title>')
  })

  it.each(['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/assets/../../secret.txt', '/%2e%2e%2fsecret.txt'])(
    'never serves files outside the root: %s',
    async (p) => {
      const { body } = await rawGet(p)
      expect(body).not.toContain('TOP-SECRET')
    },
  )

  it('rejects non-GET methods', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST' })
    expect(res.status).toBe(405)
  })
})
