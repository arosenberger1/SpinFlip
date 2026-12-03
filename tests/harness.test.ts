import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'
import { withServer } from './helpers/harness'
import { getConfig } from '@lib/config'
import * as state from '@lib/state'

const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

describe('withServer harness', () => {
  it('runs a real server on its own home and socket, then cleans everything up', async () => {
    const envBefore = { home: process.env.SPINFLIP_HOME, sock: process.env.SPINFLIP_TMUX_SOCKET }
    let home = ''
    let sock = ''
    await withServer(async (ctx) => {
      home = ctx.home
      sock = ctx.tmuxSocket
      expect(getConfig().home).toBe(ctx.home)
      expect(getConfig().enableFakeProvider).toBe(true)
      expect(getConfig().baseUrl).toBe(ctx.url)
      const res = await ctx.anonFetch('/login')
      expect(res.status).toBe(401)
      state.status.set('x', 'online')
      if (hasTmux) {
        ctx.tmux(['new-session', '-d', '-s', 'harness'])
        expect(ctx.tmux(['list-sessions', '-F', '#{session_name}']).trim()).toBe('harness')
      }
    })
    expect(fs.existsSync(home)).toBe(false)
    const uid = process.getuid?.() ?? 0
    expect(fs.existsSync(path.join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${uid}`, sock))).toBe(false)
    expect(state.status.size).toBe(0)
    expect(process.env.SPINFLIP_HOME).toBe(envBefore.home)
    expect(process.env.SPINFLIP_TMUX_SOCKET).toBe(envBefore.sock)
  })

  it('cleans up even when the test body throws', async () => {
    let home = ''
    await expect(
      withServer(async (ctx) => {
        home = ctx.home
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(fs.existsSync(home)).toBe(false)
  })

  it('sends a Bearer header from agentFetch', async () => {
    await withServer(
      async (ctx) => {
        const res = await ctx.agentFetch('tok123', '/api/echo-auth')
        expect(await res.json()).toEqual({ authorization: 'Bearer tok123' })
      },
      {
        configureRouter: (r) =>
          r.addRoute({
            method: 'GET',
            path: '/api/echo-auth',
            auth: 'public',
            handler: ({ req, res }) => {
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ authorization: req.headers.authorization }))
            },
          }),
      },
    )
  })
})
