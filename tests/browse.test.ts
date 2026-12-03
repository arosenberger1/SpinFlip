import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { withServer } from './helpers/harness'
import { issueToken } from '@lib/tokens'
import type { BrowseResponse } from '@shared/types'

// A fake home directory, so the test never lists the real one.
let fakeHome: string
let outside: string
let savedHome: string | undefined

beforeEach(() => {
  savedHome = process.env.HOME
  fakeHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sf-browse-home-')))
  outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sf-browse-out-')))
  for (const d of ['source/app', 'source/lib', '.hidden', 'node_modules', 'Documents']) fs.mkdirSync(path.join(fakeHome, d), { recursive: true })
  fs.writeFileSync(path.join(fakeHome, 'file.txt'), 'x')
  fs.symlinkSync(outside, path.join(fakeHome, 'escape'))
  process.env.HOME = fakeHome
})

afterEach(() => {
  process.env.HOME = savedHome
  fs.rmSync(fakeHome, { recursive: true, force: true })
  fs.rmSync(outside, { recursive: true, force: true })
})

describe('GET /api/browse', () => {
  it('lists the home directory: directories only, hidden and node_modules skipped', async () => {
    await withServer(async (ctx) => {
      const r = await ctx.operatorFetch('/api/browse')
      expect(r.status).toBe(200)
      const body = (await r.json()) as BrowseResponse
      expect(body.path).toBe(fakeHome)
      expect(body.homeDir).toBe(fakeHome)
      expect(body.parent).toBeNull()
      expect(body.entries.map((e) => e.name)).toEqual(['Documents', 'source'])
      expect(body.shortcuts.map((s) => s.name)).toEqual(['source', 'Documents'])
    })
  })

  it('lists a subdirectory with its parent, and hidden ones on request', async () => {
    await withServer(async (ctx) => {
      const sub = (await (await ctx.operatorFetch(`/api/browse?path=${encodeURIComponent(path.join(fakeHome, 'source'))}`)).json()) as BrowseResponse
      expect(sub.entries.map((e) => e.name)).toEqual(['app', 'lib'])
      expect(sub.parent).toBe(fakeHome)
      expect(sub.shortcuts).toEqual([])
      const hidden = (await (await ctx.operatorFetch('/api/browse?hidden=1')).json()) as BrowseResponse
      expect(hidden.entries.map((e) => e.name)).toContain('.hidden')
    })
  })

  it('refuses paths outside home, including through a symlink and ..', async () => {
    await withServer(async (ctx) => {
      for (const p of ['/etc', path.join(fakeHome, 'escape'), path.join(fakeHome, '..'), outside, '/no/such/place']) {
        const r = await ctx.operatorFetch(`/api/browse?path=${encodeURIComponent(p)}`)
        expect(r.status, p).toBe(403)
      }
    })
  })

  it('400 for a file or relative path, 404 for a missing dir inside home', async () => {
    await withServer(async (ctx) => {
      expect((await ctx.operatorFetch(`/api/browse?path=${encodeURIComponent(path.join(fakeHome, 'file.txt'))}`)).status).toBe(400)
      expect((await ctx.operatorFetch('/api/browse?path=source')).status).toBe(400)
      expect((await ctx.operatorFetch(`/api/browse?path=${encodeURIComponent(path.join(fakeHome, 'nope'))}`)).status).toBe(404)
    })
  })

  it('is operator only', async () => {
    await withServer(async (ctx) => {
      expect((await ctx.agentFetch(issueToken('a', 's'), '/api/browse')).status).toBe(403)
    })
  })
})
