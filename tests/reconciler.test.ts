/**
 * Reconciler against real tmux with the fake provider.
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'
import { withServer, type HarnessContext } from './helpers/harness'
import { startServer } from '../server/index'
import { wake, hibernate, getStatus } from '@lib/lifecycle'
import { hasToken } from '@lib/tokens'
import { resetStateForTests } from '@lib/state'
import { getConfig } from '@lib/config'
import { getAgent } from '@lib/agents'
import { reconcileOnce } from '@lib/reconciler'

const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

async function mkAgent(ctx: HarnessContext, name = 'alice'): Promise<string> {
  const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
  const r = await ctx.operatorFetch('/api/agents', { method: 'POST', body: JSON.stringify({ name, provider: 'fake', workingDirectory: dir }) })
  return (await r.json()).id
}

async function until(fn: () => boolean, ms = 6000): Promise<void> {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 100))
  }
}

describe.skipIf(!hasTmux)('reconciler', () => {
  it("a session killed behind SpinFlip's back becomes hibernated within one tick", async () => {
    await withServer(async (ctx) => {
      const id = await mkAgent(ctx)
      await wake('alice', {}, 'human')
      expect(getStatus(id)).toBe('online')
      ctx.tmux(['kill-session', '-t', '=alice'])
      await until(() => getStatus(id) === 'hibernated', 3000)
      expect(hasToken(id)).toBe(false)
    })
  }, 30_000)

  it('quitting the CLI (/exit) marks the agent exited and revokes its token', async () => {
    await withServer(async (ctx) => {
      const id = await mkAgent(ctx)
      await wake('alice', {}, 'human')
      ctx.tmux(['send-keys', '-t', '=alice:', '-l', '/exit'])
      ctx.tmux(['send-keys', '-t', '=alice:', 'Enter'])
      await until(() => getStatus(id) === 'exited', 4000)
      expect(hasToken(id)).toBe(false)
      // It stays exited on later passes (no token now, but it isn't orphaned).
      for (let i = 0; i < 3; i++) await reconcileOnce()
      expect(getStatus(id)).toBe('exited')
      await hibernate('alice', 'human')
    })
  }, 30_000)

  it('after a server restart, a surviving session is orphaned', async () => {
    await withServer(async (ctx) => {
      const id = await mkAgent(ctx)
      await wake('alice', {}, 'human')
      await ctx.server.close() // tmux keeps running
      resetStateForTests() // a new process: no tokens, no status
      const second = await startServer({ port: 0 })
      try {
        expect(getStatus(id)).toBe('orphaned')
        expect(hasToken(id)).toBe(false)
      } finally {
        await second.close()
      }
    })
  }, 30_000)

  it('picks up a hand edit to agents.json on the next tick', async () => {
    await withServer(async (ctx) => {
      await mkAgent(ctx)
      const file = getConfig().agentsFile
      const data = JSON.parse(fs.readFileSync(file, 'utf8'))
      data.agents[0].label = 'Edited'
      fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n\n')
      await reconcileOnce()
      expect(getAgent('alice')?.label).toBe('Edited')
    })
  })
})
