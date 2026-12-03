/**
 * Scheduled-task prompts typed into an awake agent,
 * against real tmux with the fake provider. The fake agent (readline) submits
 * at every newline, so multi-line behaviour is covered by the cleaner's unit
 * test; Claude, Codex and Cursor were checked live to keep typed newlines as
 * soft breaks.
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'
import { cleanPromptText, deliverPrompt, notifyAgent, pendingNotifications, resetNotifications, setNotifyTimingForTests } from '@lib/notify'
import { wake, hibernate } from '@lib/lifecycle'
import { withServer, type HarnessContext } from './helpers/harness'

describe('cleanPromptText', () => {
  it('keeps line breaks and tabs, normalizes CRLF, strips escapes and other controls', () => {
    expect(cleanPromptText('  step one\r\n\tstep two\rstep three\n')).toBe('step one\n\tstep two\nstep three')
    expect(cleanPromptText('\x1b[31mred\x1b[0m and \x1b]0;title\x07 bell\x07 nul\x00 del\x7f')).toBe('red  and   bell  nul  del')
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
  await new Promise((r) => setTimeout(r, 500)) // let the start-up output settle
}

const pane = (ctx: HarnessContext) => ctx.tmux(['capture-pane', '-p', '-t', '=alice:', '-S', '-'])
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

async function openPermissionPrompt(ctx: HarnessContext): Promise<void> {
  type(ctx, '!prompt')
  await until(() => /choice:\s*$/.test(pane(ctx).trimEnd()), 3000)
}

describe.skipIf(!hasTmux)('deliverPrompt (fake provider)', () => {
  it('types the prompt into an idle agent within 2 seconds', async () => {
    await withServer(async (ctx) => {
      await onlineAgent(ctx)
      const start = Date.now()
      const r = await deliverPrompt('alice', 'run the nightly report')
      expect(r).toEqual({ outcome: 'delivered' })
      expect(Date.now() - start).toBeLessThan(2000)
      await until(() => pane(ctx).includes('received: run the nightly report'), 1000)
      await hibernate('alice', 'human')
    })
  }, 30_000)

  it('is not typed into an open permission prompt, and is delivered once it is answered', async () => {
    await withServer(async (ctx) => {
      setNotifyTimingForTests({ retryMs: 300 })
      await onlineAgent(ctx)
      await openPermissionPrompt(ctx)
      const pending = deliverPrompt('alice', 'scheduled cleanup')
      await new Promise((r) => setTimeout(r, 1500)) // several retries
      const during = pane(ctx)
      expect(during).not.toContain('scheduled cleanup')
      expect(during).not.toContain('chose:') // the permission prompt was not answered
      expect(pendingNotifications('alice')).toBe(1)

      type(ctx, '1') // the operator answers it
      await until(() => pane(ctx).includes('chose: yes'), 3000)
      expect(await pending).toEqual({ outcome: 'delivered' })
      expect(pane(ctx)).toContain('received: scheduled cleanup')
      await hibernate('alice', 'human')
    })
  }, 30_000)

  it('is skipped, with the reason, when the agent stays blocked past the deadline', async () => {
    await withServer(async (ctx) => {
      setNotifyTimingForTests({ retryMs: 100 })
      await onlineAgent(ctx)
      await openPermissionPrompt(ctx)
      const r = await deliverPrompt('alice', 'too late', { deadlineMs: 800 })
      expect(r.outcome).toBe('skipped')
      expect(r.reason).toMatch(/permission or question prompt was still open after/)
      expect(pendingNotifications('alice')).toBe(0)
      type(ctx, '2')
      await new Promise((r) => setTimeout(r, 800))
      expect(pane(ctx)).not.toContain('too late')
      await hibernate('alice', 'human')
    })
  }, 30_000)

  it('fails at once for an agent that is not online, and when the agent goes away while waiting', async () => {
    await withServer(async (ctx) => {
      setNotifyTimingForTests({ retryMs: 200 })
      const dir = fs.mkdtempSync(path.join(ctx.home, 'work-'))
      await ctx.operatorFetch('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'bob', provider: 'fake', workingDirectory: dir }) })
      expect(await deliverPrompt('bob', 'x')).toEqual({ outcome: 'failed', reason: 'bob is not online (hibernated)' })
      expect(await deliverPrompt('nobody', 'x')).toEqual({ outcome: 'failed', reason: 'nobody no longer exists' })

      await onlineAgent(ctx)
      await openPermissionPrompt(ctx)
      const pending = deliverPrompt('alice', 'never typed')
      await new Promise((r) => setTimeout(r, 500))
      await hibernate('alice', 'human')
      expect(await pending).toEqual({ outcome: 'failed', reason: 'alice is no longer online (hibernated)' })
    })
  }, 30_000)

  it('shares the queue with notices: delivered in order, never interleaved', async () => {
    await withServer(async (ctx) => {
      setNotifyTimingForTests({ retryMs: 200 })
      await onlineAgent(ctx)
      await openPermissionPrompt(ctx)
      notifyAgent('alice', { id: 'm-1', from: 'bob', subject: 'first' })
      const pending = deliverPrompt('alice', 'second, the task')
      notifyAgent('alice', { id: 'm-2', from: 'bob', subject: 'third' })
      expect(pendingNotifications('alice')).toBe(3)
      type(ctx, '1')
      expect((await pending).outcome).toBe('delivered')
      await until(() => pane(ctx).includes('received: [MESSAGE] From: bob — third'), 6000)
      const p = pane(ctx)
      const at = (s: string) => p.indexOf(`received: ${s}`)
      expect(at('[MESSAGE] From: bob — first')).toBeGreaterThan(-1)
      expect(at('[MESSAGE] From: bob — first')).toBeLessThan(at('second, the task'))
      expect(at('second, the task')).toBeLessThan(at('[MESSAGE] From: bob — third'))
      await hibernate('alice', 'human')
    })
  }, 40_000)

  it('a server stop fails every waiting prompt', async () => {
    await withServer(async (ctx) => {
      setNotifyTimingForTests({ retryMs: 200 })
      await onlineAgent(ctx)
      await openPermissionPrompt(ctx)
      const pending = deliverPrompt('alice', 'interrupted')
      await new Promise((r) => setTimeout(r, 300))
      resetNotifications()
      expect(await pending).toEqual({ outcome: 'failed', reason: 'the server stopped' })
      type(ctx, '2')
      await hibernate('alice', 'human')
    })
  }, 30_000)
})
