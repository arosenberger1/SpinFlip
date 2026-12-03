import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

import { submitWithConfirm, paneLockCount, composerHoldsText, isSubmitConfirmed, type Transport } from '@lib/tmux-submit'

// A notice whose text paints slowly (it lands after a fixed short gap) must still be
// submitted: submitWithConfirm waits for arrival before pressing Enter. These drive the
// REAL submitWithConfirm loop against a fake claude Transport on fake timers, so a
// multi-second arrival ceiling costs no wall-clock.

const SUBMIT_DEADLINE_MS = 3000
const ECHO = '[MESSAGE] From: alice — Build is green — run: spinflip read 42'

// claude-shaped pane fixtures (bottom-most ›/❯ line = the live composer).
const NOT_LANDED = ['  (booting…)', '  › '].join('\n') // empty composer
const LANDED = ['  (context)', `  › ${ECHO}`].join('\n') // our text held, unsent
const STREAMING = ['  ✶ Frolicking…', '─────', '  ❯ ', '─────'].join('\n') // submit accepted

// Sanity: fixtures must satisfy the predicates the loop relies on, else a green
// test is vacuous.
it('fixtures are valid for the claude composer predicates', () => {
  expect(composerHoldsText('claude', LANDED, ECHO)).toBe(true)
  expect(composerHoldsText('claude', NOT_LANDED, ECHO)).toBe(false)
  expect(isSubmitConfirmed('claude', STREAMING, ECHO, true)).toBe(true)
  expect(isSubmitConfirmed('claude', LANDED, ECHO, true)).toBe(false) // still unsent
})

interface FakeOpts {
  landsAtMs: number | null
  label: string
}
function makeClaudeFake(o: FakeOpts) {
  const calls = { sendText: 0, cu: 0, enters: 0, captures: 0 }
  let submitted = false
  const transport: Transport = {
    async sendText() {
      calls.sendText++
    },
    async sendKey(k) {
      if (k === 'C-u') calls.cu++
      if (k === 'Enter') {
        calls.enters++
        // A bare Enter only submits if OUR text has already landed at fire time —
        // an Enter fired before arrival no-ops.
        const landed = o.landsAtMs !== null && Date.now() >= o.landsAtMs
        if (landed) submitted = true
      }
    },
    async capturePane() {
      calls.captures++
      if (submitted) return STREAMING
      const landed = o.landsAtMs !== null && Date.now() >= o.landsAtMs
      return landed ? LANDED : NOT_LANDED
    },
    targetLabel: `tmux/${o.label}`,
  }
  return { transport, calls, isSubmitted: () => submitted }
}

describe('slow-painting notice', () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }))
  afterEach(() => vi.useRealTimers())

  it('submitWithConfirm waits out the slow paint, then confirms the submit', async () => {
    const { transport, isSubmitted, calls } = makeClaudeFake({ landsAtMs: 1050, label: 'new' })
    const p = submitWithConfirm(transport, ECHO, { program: 'claude', deadlineMs: SUBMIT_DEADLINE_MS })
    await vi.advanceTimersByTimeAsync(SUBMIT_DEADLINE_MS + 500)
    expect(await p).toBe('confirmed') // CONFIRMED
    expect(isSubmitted()).toBe(true)
    expect(calls.enters).toBeGreaterThanOrEqual(1) // Enter fired only AFTER arrival
    expect(paneLockCount()).toBe(0) // no leaked pane lock
  })
})

describe('pane lock', () => {
  it('submitWithConfirm takes its own pane lock and drains it to 0', async () => {
    vi.useFakeTimers({ now: 0 })
    try {
      const { transport } = makeClaudeFake({ landsAtMs: 0, label: 'lock' })
      const p = submitWithConfirm(transport, ECHO, { program: 'claude', deadlineMs: SUBMIT_DEADLINE_MS })
      await vi.advanceTimersByTimeAsync(SUBMIT_DEADLINE_MS + 500)
      await p
      expect(paneLockCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
