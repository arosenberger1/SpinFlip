import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { withServer, type HarnessContext } from './helpers/harness'

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest-of-png')])
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg')])

async function mkAgent(ctx: HarnessContext): Promise<string> {
  const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
  const r = await ctx.operatorFetch('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: 'alice', provider: 'claude', workingDirectory: dir }),
  })
  return (await r.json()).id
}

const put = (ctx: HarnessContext, body: Buffer, type: string) =>
  ctx.operatorFetch('/api/agents/alice/avatar', { method: 'PUT', headers: { 'Content-Type': type }, body: new Uint8Array(body) })

describe('avatars', () => {
  it('accepts a PNG and serves back the same bytes', async () => {
    await withServer(async (ctx) => {
      const id = await mkAgent(ctx)
      const r = await put(ctx, PNG, 'image/png')
      expect(r.status).toBe(200)
      expect((await r.json()).avatarFile).toBe(`${id}.png`)
      const g = await ctx.operatorFetch('/api/agents/alice/avatar')
      expect(g.headers.get('content-type')).toBe('image/png')
      expect(g.headers.get('cache-control')).toBe('no-cache')
      expect(Buffer.from(await g.arrayBuffer()).equals(PNG)).toBe(true)
      // agents may view avatars
      const t = ctx.liveAgentToken(id, 'alice')
      expect((await ctx.agentFetch(t, '/api/agents/alice/avatar')).status).toBe(200)
      expect((await ctx.agentFetch(t, '/api/agents/alice/avatar', { method: 'PUT', body: new Uint8Array(PNG) })).status).toBe(403)
    })
  })

  it('replaces an older avatar of another type', async () => {
    await withServer(async (ctx) => {
      const id = await mkAgent(ctx)
      await put(ctx, PNG, 'image/png')
      expect((await put(ctx, JPEG, 'image/jpeg')).status).toBe(200)
      expect(fs.readdirSync(path.join(ctx.home, 'avatars')).sort()).toEqual([`${id}.jpg`])
      expect((await ctx.operatorFetch('/api/agents/alice/avatar')).headers.get('content-type')).toBe('image/jpeg')
    })
  })

  it('rejects wrong magic bytes, unsupported types and files over 2 MB', async () => {
    await withServer(async (ctx) => {
      await mkAgent(ctx)
      expect((await put(ctx, JPEG, 'image/png')).status).toBe(400)
      expect((await put(ctx, Buffer.from('<svg/>'), 'image/svg+xml')).status).toBe(415)
      const big = Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)])
      expect((await put(ctx, big, 'image/png')).status).toBe(413)
      expect((await ctx.operatorFetch('/api/agents/alice/avatar')).status).toBe(404)
    })
  })

  it('DELETE removes the file and the reference', async () => {
    await withServer(async (ctx) => {
      await mkAgent(ctx)
      await put(ctx, PNG, 'image/png')
      expect((await ctx.operatorFetch('/api/agents/alice/avatar', { method: 'DELETE' })).status).toBe(200)
      expect((await ctx.operatorFetch('/api/agents/alice/avatar')).status).toBe(404)
      expect(fs.readdirSync(path.join(ctx.home, 'avatars'))).toEqual([])
      expect((await (await ctx.operatorFetch('/api/agents/alice')).json()).avatarFile).toBeUndefined()
    })
  })
})
