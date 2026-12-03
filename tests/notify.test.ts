import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'
import { cleanTerminalText, notificationLine, notifyAgent, pendingNotifications, setNotifyTimingForTests, NOTIFY_MAX_CHARS } from '@lib/notify'
import { wake, hibernate } from '@lib/lifecycle'
import { withServer, type HarnessContext } from './helpers/harness'

describe('cleanTerminalText', () => {
  it('removes colour codes, CR, LF and BEL', () => {
    expect(cleanTerminalText('\x1b[31mred\x1b[0m\r\nnext\x07 line')).toBe('red next line')
  })

  it('removes OSC sequences, other controls and DEL, and collapses whitespace', () => {
    expect(cleanTerminalText('a\x1b]0;title\x07b\x00c\x7fd\t\te   f')).toBe('a b c d e f')
    expect(cleanTerminalText('x'.repeat(500))).toHaveLength(NOTIFY_MAX_CHARS)
  })

  it('keeps the id intact when the subject is long', () => {
    const line = notificationLine({ id: 'abc-123', from: 'alice', subject: 'S'.repeat(500) + '\x1b[2J' })
    expect(line.length).toBeLessThanOrEqual(NOTIFY_MAX_CHARS)
    expect(line.endsWith('run: spinflip read abc-123')).toBe(true)
    expect(line).not.toMatch(/[\x00-\x1f]/)
  })
})

const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

async function onlineAgent(ctx: HarnessContext, name = 'alice'): Promise<void> {
  const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
  await ctx.operatorFetch('/api/agents', { method: 'POST', body: JSON.stringify({ name, provider: 'fake', workingDirectory: dir }) })
  expect((await wake(name, {}, 'human')).data).toMatchObject({ status: 'online' })
}

const pane = (ctx: HarnessContext) => ctx.tmux(['capture-pane', '-p', '-t', '=alice:'])
const type = (ctx: HarnessContext, text: string) => {
  ctx.tmux(['send-keys', '-t', '=alice:', '-l', text])
  ctx.tmux(['send-keys', '-t', '=alice:', 'Enter'])
}

async function until(fn: () => boolean, ms: number): Promise<number> {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error(`timed out after ${ms} ms`)
    await new Promise((r) => setTimeout(r, 50))
  }
  return Date.now() - start
}

describe.skipIf(!hasTmux)('notifyAgent (fake provider)', () => {
  it('a message to an online agent shows up in its pane within 2 seconds', async () => {
    await withServer(async (ctx) => {
      await onlineAgent(ctx)
      await new Promise((r) => setTimeout(r, 500)) // let the start-up output settle
      notifyAgent('alice', { id: 'm-1', from: 'bob', subject: 'build is green' })
      const took = await until(() => pane(ctx).includes('received: [MESSAGE] From: bob — build is green — run: spinflip read m-1'), 2000)
      expect(took).toBeLessThan(2000)
      await hibernate('alice', 'human')
    })
  }, 30_000)

  it('is not typed into an open permission prompt, and is delivered once it is answered', async () => {
    await withServer(async (ctx) => {
      setNotifyTimingForTests({ retryMs: 300 })
      await onlineAgent(ctx)
      type(ctx, '!prompt')
      await until(() => /choice:\s*$/.test(pane(ctx).trimEnd()), 3000)

      notifyAgent('alice', { id: 'm-2', from: 'bob', subject: 'hello' })
      await new Promise((r) => setTimeout(r, 1500)) // several retries
      const during = pane(ctx)
      expect(during).not.toContain('[MESSAGE]')
      expect(during).not.toContain('chose:') // the prompt was not answered
      expect(pendingNotifications('alice')).toBe(1)

      type(ctx, '1') // the operator answers the prompt
      await until(() => pane(ctx).includes('chose: yes'), 3000)
      await until(() => pane(ctx).includes('received: [MESSAGE] From: bob — hello — run: spinflip read m-2'), 4000)
      await until(() => pendingNotifications('alice') === 0, 3000) // confirmed, then dequeued
      await hibernate('alice', 'human')
    })
  }, 30_000)

  it('sends nothing to an agent that is not online', async () => {
    await withServer(async (ctx) => {
      const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
      await ctx.operatorFetch('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'alice', provider: 'fake', workingDirectory: dir }) })
      notifyAgent('alice', { id: 'm-3', from: 'bob', subject: 'x' })
      expect(pendingNotifications('alice')).toBe(0)
    })
  })

  it('drops a notice that waited longer than the limit', async () => {
    await withServer(async (ctx) => {
      setNotifyTimingForTests({ retryMs: 100, maxAgeMs: 400 })
      await onlineAgent(ctx)
      type(ctx, '!prompt')
      await until(() => /choice:\s*$/.test(pane(ctx).trimEnd()), 3000)
      notifyAgent('alice', { id: 'm-4', from: 'bob', subject: 'late' })
      await until(() => pendingNotifications('alice') === 0, 3000)
      type(ctx, '2')
      await new Promise((r) => setTimeout(r, 800))
      expect(pane(ctx)).not.toContain('[MESSAGE]')
      await hibernate('alice', 'human')
    })
  }, 30_000)
})
