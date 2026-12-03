/**
 * The brief line at wake,
 * against real tmux with the fake agent.
 */
import { describe, it, expect, afterEach } from 'vitest'
import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'
import { getAgent } from '@lib/agents'
import { getStatus, hibernate, wake } from '@lib/lifecycle'
import { getFlag } from '@lib/attention'
import { newCheckpointId, saveCheckpoint } from '@lib/memory'
import { BRIEF_LINE, isWatchingMemoryFetch, setMemoryFetchTimeoutForTests } from '@lib/memory-wake'
import { CHECKPOINT_SECTIONS } from '@shared/constants'
import { withServer, type HarnessContext } from './helpers/harness'

const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

afterEach(() => setMemoryFetchTimeoutForTests(null))

const VALID = CHECKPOINT_SECTIONS.map((s) => `## ${s}\nNone\n`).join('\n')

async function until(fn: () => boolean, ms: number, what: string): Promise<void> {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error(`timed out after ${ms} ms waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

async function mkAgent(ctx: HarnessContext, extra: Record<string, unknown> = {}): Promise<string> {
  const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
  const r = await ctx.operatorFetch('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: 'alice', provider: 'fake', workingDirectory: dir, startPrompt: 'start-${agentName}', ...extra }),
  })
  return (await r.json()).id
}

const pane = (ctx: HarnessContext) => ctx.tmux(['capture-pane', '-p', '-t', '=alice:', '-S', '-', '-J'])
const firstTyped = (ctx: HarnessContext) => pane(ctx).match(/^received: (.*)$/m)?.[1] ?? ''

describe.skipIf(!hasTmux)('the brief line at wake (fake provider)', () => {
  it('no checkpoint: no line; memory off: no line either', async () => {
    await withServer(async (ctx) => {
      const id = await mkAgent(ctx)
      await wake('alice', {}, 'human')
      await until(() => !!firstTyped(ctx), 5000, 'the start prompt')
      expect(firstTyped(ctx)).toBe('start-alice')
      expect(isWatchingMemoryFetch(id)).toBe(false)
      await hibernate('alice', 'human')

      saveCheckpoint(id, { id: newCheckpointId(), text: VALID, reason: 'manual', sessionId: 's' })
      await ctx.operatorFetch('/api/agents/alice', { method: 'PATCH', body: JSON.stringify({ memory: false }) })
      await wake('alice', {}, 'human')
      await until(() => !!firstTyped(ctx), 5000, 'the start prompt')
      expect(firstTyped(ctx)).toBe('start-alice')
      await hibernate('alice', 'human')
    })
  }, 40_000)

  it('with a checkpoint the prompt starts with the brief line; fetching in time leaves no flag', async () => {
    await withServer(async (ctx) => {
      setMemoryFetchTimeoutForTests(3000)
      const id = await mkAgent(ctx)
      saveCheckpoint(id, { id: newCheckpointId(), text: VALID, reason: 'hibernate', sessionId: 's' })
      expect((await wake('alice', {}, 'human')).data).toMatchObject({ status: 'online' })
      await until(() => !!firstTyped(ctx), 5000, 'the prompt')
      expect(firstTyped(ctx)).toBe(`${BRIEF_LINE} start-alice`)
      expect(isWatchingMemoryFetch(id)).toBe(true)
      ctx.tmux(['send-keys', '-t', '=alice:', '-l', '!spinflip brief'])
      ctx.tmux(['send-keys', '-t', '=alice:', 'Enter'])
      await until(() => pane(ctx).includes('# Latest checkpoint'), 5000, 'brief output')
      expect(isWatchingMemoryFetch(id)).toBe(false)
      await new Promise((r) => setTimeout(r, 3500))
      expect(getFlag(id)).toBeUndefined()
      await hibernate('alice', 'human')
    })
  }, 40_000)

  it('not fetching in time flags the agent and keeps it online', async () => {
    await withServer(async (ctx) => {
      setMemoryFetchTimeoutForTests(1500)
      const id = await mkAgent(ctx)
      saveCheckpoint(id, { id: newCheckpointId(), text: VALID, reason: 'manual', sessionId: 's' })
      await wake('alice', {}, 'human')
      await until(() => !!firstTyped(ctx), 5000, 'the prompt')
      expect(firstTyped(ctx)).toBe(`${BRIEF_LINE} start-alice`)
      await until(() => !!getFlag(id), 5000, 'the flag')
      expect(getFlag(id)).toBe('memory not fetched after wake')
      expect(getStatus(id)).toBe('online')
      await hibernate('alice', 'human')
      expect(getFlag(id)).toBeUndefined()
    })
  }, 40_000)

  it('a scheduled task that wakes the agent gets the line before its task prompt', async () => {
    await withServer(async (ctx) => {
      const id = await mkAgent(ctx)
      saveCheckpoint(id, { id: newCheckpointId(), text: VALID, reason: 'manual', sessionId: 's' })
      await wake('alice', { prompt: 'run the nightly report' }, 'scheduler')
      await until(() => !!firstTyped(ctx), 5000, 'the prompt')
      expect(firstTyped(ctx)).toBe(`${BRIEF_LINE} run the nightly report`)
      expect(getAgent(id)).toBeDefined()
      await hibernate('alice', 'human')
    })
  }, 40_000)
})
