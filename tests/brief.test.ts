/** The brief: the latest checkpoint with memory on, the unread count, and the memory fetch. */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { withServer, type HarnessContext } from './helpers/harness'
import { newCheckpointId, saveCheckpoint } from '@lib/memory'
import { currentSessionId } from '@lib/tokens'
import { isWatchingMemoryFetch, watchMemoryFetch } from '@lib/memory-wake'
import { EMPTY_BRIEF } from '@lib/brief'
import { CHECKPOINT_SECTIONS } from '@shared/constants'

const CHECKPOINT = CHECKPOINT_SECTIONS.map((s) => `## ${s}\nNone\n`).join('\n')

async function setup(ctx: HarnessContext) {
  const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
  const ids: Record<string, string> = {}
  for (const name of ['alice', 'bob']) {
    const r = await ctx.operatorFetch('/api/agents', { method: 'POST', body: JSON.stringify({ name, provider: 'fake', workingDirectory: dir }) })
    ids[name] = (await r.json()).id
  }
  const tokens: Record<string, string> = {}
  const tok = (n: string) => (tokens[n] ??= ctx.liveAgentToken(ids[n], n))
  const brief = async (n: string, p = '/api/brief') => ((await (await ctx.agentFetch(tok(n), p)).json()) as { text: string }).text
  return { ids, tok, brief }
}

describe('spinflip brief', () => {
  it('the checkpoint only with memory on, the unread count; memory show is an alias', async () => {
    await withServer(async (ctx) => {
      const { ids, tok, brief } = await setup(ctx)
      expect(await brief('alice')).toBe(EMPTY_BRIEF)
      saveCheckpoint(ids.alice, { id: newCheckpointId(), text: CHECKPOINT, reason: 'hibernate', sessionId: 's' })
      await ctx.agentFetch(tok('bob'), '/api/messages', { method: 'POST', body: JSON.stringify({ to: 'alice', subject: 'hello', body: 'a note' }) })
      const text = await brief('alice')
      expect(text).toMatch(/^# Latest checkpoint \(\d{4}-\d\d-\d\d \d\d:\d\d UTC, hibernate\)\n\n## Objective/)
      expect(text.trimEnd().endsWith('Unread messages: 1 (run: spinflip inbox)')).toBe(true)
      expect(await brief('alice', '/api/memory/show')).toBe(text)

      await ctx.operatorFetch('/api/agents/alice', { method: 'PATCH', body: JSON.stringify({ memory: false }) })
      expect(await brief('alice')).toBe('Unread messages: 1 (run: spinflip inbox)\n')
    })
  })

  it('agents only; fetching it ends the memory-fetch watch of the same session', async () => {
    await withServer(async (ctx) => {
      const { ids, tok } = await setup(ctx)
      expect((await ctx.operatorFetch('/api/brief')).status).toBe(403)
      await ctx.agentFetch(tok('alice'), '/api/whoami')
      const session = currentSessionId(ids.alice)!
      watchMemoryFetch(ids.alice, 'another-session')
      await ctx.agentFetch(tok('alice'), '/api/brief')
      expect(isWatchingMemoryFetch(ids.alice)).toBe(true)
      watchMemoryFetch(ids.alice, session)
      expect((await ctx.agentFetch(tok('alice'), '/api/brief')).status).toBe(200)
      expect(isWatchingMemoryFetch(ids.alice)).toBe(false)
    })
  })
})
