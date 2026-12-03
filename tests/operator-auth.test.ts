import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { execFileSync } from 'child_process'
import { ensureOperatorKey, operatorCookieValue, safeEqual, OPERATOR_COOKIE } from '@lib/operator-auth'
import { withServer } from './helpers/harness'

describe('operator key', () => {
  it('creates the key file with mode 0600 and reuses it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-opkey-'))
    try {
      const file = path.join(dir, 'operator.key')
      const key = ensureOperatorKey(file)
      expect(Buffer.from(key, 'base64url')).toHaveLength(32)
      expect(fs.statSync(file).mode & 0o777).toBe(0o600)
      expect(ensureOperatorKey(file)).toBe(key)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('tightens a key file with loose permissions', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-opkey-'))
    try {
      const file = path.join(dir, 'operator.key')
      fs.writeFileSync(file, 'handmade-key\n', { mode: 0o644 })
      fs.chmodSync(file, 0o644)
      expect(ensureOperatorKey(file)).toBe('handmade-key')
      expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('derives a stable cookie value that is not the key', () => {
    const v = operatorCookieValue('k1')
    expect(v).toBe(operatorCookieValue('k1'))
    expect(v).not.toBe(operatorCookieValue('k2'))
    expect(v).not.toContain('k1')
  })

  it('safeEqual compares correctly across lengths', () => {
    expect(safeEqual('abc', 'abc')).toBe(true)
    expect(safeEqual('abc', 'abcd')).toBe(false)
    expect(safeEqual('', 'x')).toBe(false)
  })
})

describe('GET /login', () => {
  it('rejects a wrong or missing key with 401 and no cookie', async () => {
    await withServer(async (ctx) => {
      for (const q of ['?key=wrong', '', '?key=']) {
        const res = await ctx.anonFetch(`/login${q}`, { redirect: 'manual' })
        expect(res.status).toBe(401)
        expect(res.headers.get('set-cookie')).toBeNull()
      }
    })
  })

  it('sets the HttpOnly SameSite=Strict cookie and redirects for the right key', async () => {
    await withServer(async (ctx) => {
      const key = fs.readFileSync(path.join(ctx.home, 'operator.key'), 'utf8').trim()
      const res = await ctx.anonFetch(`/login?key=${encodeURIComponent(key)}`, { redirect: 'manual' })
      expect(res.status).toBe(302)
      expect(res.headers.get('location')).toBe('/')
      expect(res.headers.get('cache-control')).toBe('no-store')
      const cookie = res.headers.get('set-cookie') ?? ''
      expect(cookie).toContain(`${OPERATOR_COOKIE}=${operatorCookieValue(key)}`)
      expect(cookie).toMatch(/HttpOnly/)
      expect(cookie).toMatch(/SameSite=Strict/)
      expect(cookie).toMatch(/Path=\//)
      expect(cookie).not.toContain(key)
      expect(ctx.operatorCookie).toBe(`${OPERATOR_COOKIE}=${operatorCookieValue(key)}`)
    })
  })

  it('yarn login-url prints the URL for the existing key', async () => {
    await withServer(async (ctx) => {
      const key = fs.readFileSync(path.join(ctx.home, 'operator.key'), 'utf8').trim()
      const out = execFileSync('node', ['--import', 'tsx', 'scripts/login-url.ts'], {
        encoding: 'utf8',
        env: { ...process.env, SPINFLIP_HOME: ctx.home, PORT: '24000' },
      })
      expect(out.trim()).toBe(`http://127.0.0.1:24000/login?key=${encodeURIComponent(key)}`)
    })
  })
})
