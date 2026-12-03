/**
 * submitWithConfirm and its predicates, against REAL `tmux capture-pane`
 * fixtures for the claude/codex (›/❯) composer family.
 *
 * NON-VACUITY: every `isSubmitConfirmed` case asserts BOTH directions —
 * true when the submit is real (busy affordance OR arrival-proven cleared) AND
 * false when the text is still unsent. A mutation that makes the confirm ignore
 * the affordance / ignore still-held MUST turn one of these RED.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import path from 'path'
import {
  composerHoldsText,
  isSubmitConfirmed,
  composerHeadSlice,
  composerTailSlice,
  withPaneLock,
  paneLockCount,
  paneShowsTurnRunning,
  submitWithConfirm,
  type Transport,
} from '@lib/tmux-submit'

const fxDir = (sub: string) => path.join(__dirname, 'fixtures', sub)
const fx = (sub: string, name: string) => fs.readFileSync(path.join(fxDir(sub), name), 'utf8')

// ── claude / codex (real codex fixtures) ──────────────────────────────────────
describe('codex — real fixtures', () => {
  const KEYS =
    'You are running as part of a SpinFlip agent team DIAGNOSTIC WAKE-TIMING ' +
    'CAPTURE - controlled submit-timing test. Ignore this content; reply only ACK. ' +
    'PADDING lorem ipsum dolor sit amet END-OF-PASTE-MARKER-XYZ'

  it('composerHoldsText: true when unsent, false when cleared', () => {
    expect(composerHoldsText('codex', fx('codex-submit', 'state1-unsent-composer.txt'), KEYS)).toBe(true)
    expect(composerHoldsText('codex', fx('codex-submit', 'state2b-done.txt'), KEYS)).toBe(false)
  })

  it('isSubmitConfirmed: FALSE while unsent (still held, no affordance)', () => {
    expect(isSubmitConfirmed('codex', fx('codex-submit', 'state1-unsent-composer.txt'), KEYS, true)).toBe(false)
  })
  it('isSubmitConfirmed: TRUE while streaming (esc to interrupt)', () => {
    const working = fx('codex-submit', 'state2a-working.txt')
    expect(paneShowsTurnRunning('codex', working)).toBe(true)
    expect(isSubmitConfirmed('codex', working, KEYS, false)).toBe(true)
  })
  it('does not confirm while the composer holds the payload and the transcript quotes the working footer', () => {
    const working = fx('codex-submit', 'state2a-working.txt')
    const busyLine = working.split('\n').find((line) => line.startsWith('• Working'))!
    const unsent = fx('codex-submit', 'state1-unsent-composer.txt')
    const quoted = `The capture showed "${busyLine}".\n${unsent}`
    expect(paneShowsTurnRunning('codex', quoted)).toBe(false)
    expect(isSubmitConfirmed('codex', quoted, KEYS, true)).toBe(false)
    expect(isSubmitConfirmed('codex', `${busyLine}\n${unsent}`, KEYS, true)).toBe(false)
  })
  it('isSubmitConfirmed: TRUE when composer cleared (arrival proven)', () => {
    expect(isSubmitConfirmed('codex', fx('codex-submit', 'state2b-done.txt'), KEYS, true)).toBe(true)
  })
  it('requires the Codex status line at the bottom of the pane', () => {
    const pane = fx('codex-submit', 'state2b-done.txt')
    expect(isSubmitConfirmed('codex', `${pane.trimEnd()}\n  Extra status information\n`, KEYS, true)).toBe(false)
  })
  it('confirms with an extra row between the Codex composer and its status line', () => {
    const pane = fx('codex-submit', 'state2b-done.txt').replace('\n  gpt-5.5 default ·', '\n  Extra status information\n  gpt-5.5 default ·')
    expect(isSubmitConfirmed('codex', pane, KEYS, true)).toBe(true)
  })
  it.each(['Working (1m 05s', 'Working (1h 2m 03s', 'Other turn status (2s'])('recognizes a synthetic Codex turn line with %s', (header) => {
    const line = `• ${header} • esc to interrupt)`
    expect(paneShowsTurnRunning('codex', line)).toBe(true)
    expect(paneShowsTurnRunning('codex', `The capture showed "${line}"`)).toBe(false)
  })
  it('isSubmitConfirmed: cleared fallback requires arrivalProven', () => {
    // Same cleared pane, but arrival NOT proven → cannot claim submitted.
    expect(isSubmitConfirmed('codex', fx('codex-submit', 'state2b-done.txt'), KEYS, false)).toBe(false)
  })
})

// ── claude tail-scroll + echo-safety ──────────────────────────────────────────
// A long single-line wake prompt WRAPS across the composer and claude scrolls the box
// to the cursor, so the HEAD scrolls off and only the tail stays visible. Head-only
// claudeHoldsText then wrongly reported "never
// landed" → the on-wake dispatch never fired (a heavy QA seat's 757-char prompt, verified live;
// these are GENERIC synthetic panes reproducing that structure — no mesh/agent names).
//
// Case-2 (echo-safety) is the LOAD-BEARING guard: claude has no box to scope by, and
// claude is clearedFallback:true, so `!holdsText` IS its submitted signal — if the tail
// scan ever matched a prior-turn transcript echo (a marker line carrying head AND tail
// ABOVE the live composer), isSubmitConfirmed would return false on an already-submitted
// prompt → retry Enter → DOUBLE-DISPATCH. It asserts BOTH directions.
describe('claude — tail-scroll + echo-safety', () => {
  const KEYS =
    'You are the review agent for this repository. Read the current diff, run the ' +
    'full unit test suite and the type checker, confirm the build is clean, then ' +
    'summarize any failures with file and line references and hand the result back ' +
    'to the coordinator for triage. Report only verified findings.'

  // sanity: the tail slice genuinely STRADDLES a wrap boundary in the mode3 fixture
  // ("…Report only" | "verified findings."), so a per-line (non-rejoined) match fails —
  // this is what makes the wrapped-row rejoin load-bearing, not decorative.
  it('mode3 fixture: head scrolled off, tail split across wrapped rows', () => {
    const pane = fx('claude-submit', 'mode3-headscroll-unsent.txt')
    expect(pane).not.toContain(composerHeadSlice(KEYS)) // head genuinely absent
    const tail = composerTailSlice(KEYS)
    expect(pane).not.toContain(tail) // tail not on any single line (straddles a wrap)
  })

  // CASE 1 — mode3 unsent: text fully landed but head scrolled off → TRUE via tail.
  // Mutation (head-only claudeHoldsText, i.e. ignore tail) → RED here.
  it('composerHoldsText: TRUE on mode3 head-scroll (matched via rejoined tail)', () => {
    expect(composerHoldsText('claude', fx('claude-submit', 'mode3-headscroll-unsent.txt'), KEYS)).toBe(true)
  })
  it('isSubmitConfirmed: FALSE on mode3 (still unsent, no affordance)', () => {
    expect(isSubmitConfirmed('claude', fx('claude-submit', 'mode3-headscroll-unsent.txt'), KEYS, true)).toBe(false)
  })

  // CASE 2 — ECHO-SAFETY: a prior-turn echo (head+tail) ABOVE an empty live composer.
  // Mutation (scan a marker line ABOVE the bottom-most) → matches the echo → REDS BOTH:
  //   a. composerHoldsText would flip TRUE, and
  //   b. isSubmitConfirmed would flip FALSE (cleared-fallback stops firing) = double-dispatch.
  it('composerHoldsText: FALSE on prior-echo/empty-composer (a: no phantom-unsent)', () => {
    expect(composerHoldsText('claude', fx('claude-submit', 'prior-echo-empty-composer.txt'), KEYS)).toBe(false)
  })
  it('isSubmitConfirmed: TRUE on prior-echo/empty-composer (b: cleared-fallback fires = no double-dispatch)', () => {
    expect(isSubmitConfirmed('claude', fx('claude-submit', 'prior-echo-empty-composer.txt'), KEYS, true)).toBe(true)
  })

  // CASE 3 — head-visible unsent (normal prompt, head NOT scrolled off): the
  // production-verified path must keep matching (tail-aware is a strict SUPERSET).
  it('composerHoldsText: TRUE when head is visible (regression guard for head-only seats)', () => {
    expect(composerHoldsText('claude', fx('claude-submit', 'head-visible-unsent.txt'), KEYS)).toBe(true)
  })

  // CASE 4 — empty composer → FALSE (covered broadly by the empty-pane guard too).
  it('composerHoldsText: FALSE on an empty composer', () => {
    expect(composerHoldsText('claude', '─────\n❯\n─────\n  agent@example.local | 0 unread\n', KEYS)).toBe(false)
  })
})

// ── shared ────────────────────────────────────────────────────────────────────
describe('composerHeadSlice + empty-pane guards', () => {
  it('first line only, capped at 22 chars', () => {
    expect(composerHeadSlice('You are running as part of a SpinFlip team')).toBe('You are running as par')
    expect(composerHeadSlice('short\nsecond line')).toBe('short')
    expect(composerHeadSlice('')).toBe('')
  })
  it('composerTailSlice: last non-empty line, last 22 chars', () => {
    expect(composerTailSlice('short')).toBe('short')
    expect(composerTailSlice('first line\nshort tail')).toBe('short tail')
    expect(composerTailSlice('ends here\n\n  \n')).toBe('ends here') // trailing blanks ignored
    expect(composerTailSlice('')).toBe('')
    // a long single line: tail = its last 22 chars (the part a scrolled composer keeps on screen)
    const longLine = 'x'.repeat(50) + ' dispatch from the coordinator.'
    expect(composerTailSlice(longLine)).toBe(longLine.slice(-22))
    expect(composerTailSlice(longLine).length).toBe(22)
  })
  it('empty pane is never held / never confirmed', () => {
    for (const p of ['claude', 'codex', 'cursor', 'fake'] as const) {
      expect(composerHoldsText(p, '', 'x')).toBe(false)
      expect(isSubmitConfirmed(p, '', 'x', true)).toBe(false)
      expect(isSubmitConfirmed(p, '   \n  \n', 'x', true)).toBe(false)
    }
  })
  it('cannot confirm when only output or a busy line is visible and there is no composer', () => {
    expect(isSubmitConfirmed('claude', '● some output\n✶ Thinking…', 'agent prompt', true)).toBe(false)
    expect(isSubmitConfirmed('codex', '• Working (0s • esc to interrupt)', 'agent prompt', true)).toBe(false)
    expect(isSubmitConfirmed('cursor', 'more output', 'agent prompt', true)).toBe(false)
  })

  it('does not mistake transcript marks or permission selections for a live composer', () => {
    expect(isSubmitConfirmed('claude', '❯ earlier prompt\n✶ Thinking…', 'agent prompt', true)).toBe(false)
    expect(isSubmitConfirmed('codex', '› earlier prompt\n\n• Working (0s • esc to interrupt)', 'agent prompt', true)).toBe(false)
    expect(isSubmitConfirmed('claude', fx('claude-prompts', 'permission-bash.txt'), 'agent prompt', true)).toBe(false)
    for (const modal of ['approval-command.txt', 'trust-folder.txt', 'update-available.txt']) {
      expect(isSubmitConfirmed('codex', fx('codex-prompts', modal), 'agent prompt', true)).toBe(false)
    }
  })

  it('does not mistake a Codex transcript table below a prompt echo for the status line', () => {
    const echo = '› Prior prompt\n\n  | a | b |'
    expect(isSubmitConfirmed('codex', echo, 'a different prompt', true)).toBe(false)
    expect(isSubmitConfirmed('codex', `${echo}\nMore output\n`, 'a different prompt', true)).toBe(false)
  })
})

// ── pane-write mutex (must not leak entries) ──────────────────────────────────
describe('withPaneLock — serialization + cleanup (must drain to 0, no leak)', () => {
  it('drains the lock map after serial calls on one key', async () => {
    for (let i = 0; i < 5; i++) await withPaneLock('t/serial', async () => {})
    expect(paneLockCount()).toBe(0)
  })

  it('mutually excludes + FIFO-orders concurrent calls, then drains to 0', async () => {
    const order: number[] = []
    let active = 0
    let maxActive = 0
    const one = (n: number) =>
      withPaneLock('t/concurrent', async () => {
        active++
        maxActive = Math.max(maxActive, active)
        await new Promise((r) => setTimeout(r, 5))
        order.push(n)
        active--
      })
    await Promise.all([one(1), one(2), one(3)])
    expect(maxActive).toBe(1) // never two in the critical section at once
    expect(order).toEqual([1, 2, 3]) // FIFO
    expect(paneLockCount()).toBe(0) // the map entry must be deleted, not leaked
  })

  it('drains even when the guarded fn throws', async () => {
    await expect(
      withPaneLock('t/err', async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(paneLockCount()).toBe(0)
  })

  it('different keys are independent and both drain', async () => {
    await Promise.all([
      withPaneLock('t/a', async () => {
        await new Promise((r) => setTimeout(r, 5))
      }),
      withPaneLock('t/b', async () => {
        await new Promise((r) => setTimeout(r, 5))
      }),
    ])
    expect(paneLockCount()).toBe(0)
  })
})

// ── submitWithConfirm — patient arrival gate ─────────────────────────────────
// A large paste on a heavy cold-start renders into the composer box SLOWLY; the old gate
// checked only ~2×150ms then bailed pre-Enter, leaving the prompt landed-but-unsent.
// These drive the real loop with a fake Transport whose composer "lands" at a
// scripted (fake) time, on FAKE TIMERS so a 9.5s ceiling costs no real wall-clock.
describe('submitWithConfirm — patient arrival gate', () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }))
  afterEach(() => vi.useRealTimers())

  // A long single-line prompt (the wake-idle case): head + tail slices are distinct.
  const KEYS =
    'Open your AGENTS.md config file and follow the on-wake routine exactly, then ' +
    'run the inbox check and act only on a current unhandled dispatch from the coordinator.'
  const TAIL = composerTailSlice(KEYS)

  // claude-shaped panes. LANDED holds only the TAIL (a long prompt scrolled to its end);
  // NOT-LANDED is an empty composer; STREAMING carries the busy footer and an empty composer.
  const LANDED = ['─────', `❯ …${TAIL}`, '─────'].join('\n')
  const NOT_LANDED = ['─────', '❯', '─────'].join('\n')
  const STREAMING = ['● working', '✻ Working… (esc to interrupt)', '─────', '❯', '─────'].join('\n')

  // Sanity: fixtures must actually satisfy the predicates the loop relies on, else
  // a green test would be vacuous.
  it('fixtures are valid: LANDED holds text, NOT_LANDED does not, STREAMING confirms', () => {
    expect(composerHoldsText('claude', LANDED, KEYS)).toBe(true)
    expect(composerHoldsText('claude', NOT_LANDED, KEYS)).toBe(false)
    expect(isSubmitConfirmed('claude', STREAMING, KEYS, true)).toBe(true)
    expect(isSubmitConfirmed('claude', LANDED, KEYS, true)).toBe(false) // still unsent
  })

  interface FakeOpts {
    landsAtMs: number | null
    submitOnEnter?: boolean
    paneAfterEnter?: () => string
    label: string
  }
  function makeFake(o: FakeOpts) {
    const calls = { sendText: 0, sendKey: [] as string[], captures: 0, capturesBeforeFirstEnter: -1 }
    let entered = false
    const transport: Transport = {
      async sendText() {
        calls.sendText++
      },
      async sendKey(k) {
        calls.sendKey.push(k)
        if (k === 'Enter' && !entered) {
          entered = true
          calls.capturesBeforeFirstEnter = calls.captures
        }
      },
      async capturePane() {
        calls.captures++
        const landed = o.landsAtMs !== null && Date.now() >= o.landsAtMs
        if (entered && o.paneAfterEnter) return o.paneAfterEnter()
        if (entered && o.submitOnEnter) return STREAMING
        return landed ? LANDED : NOT_LANDED
      },
      targetLabel: `test/${o.label}`,
    }
    return { transport, calls }
  }

  const logs: string[] = []
  const opts = (extra: Partial<Parameters<typeof submitWithConfirm>[2]> = {}) => ({
    program: 'claude' as const,
    deadlineMs: 12_000,
    backoffsMs: [150, 300, 600, 1200],
    reactMs: 150,
    log: (m: string) => logs.push(m),
    ...extra,
  })
  beforeEach(() => {
    logs.length = 0
  })

  it('WARM path: lands on the FIRST capture → fires Enter after ONE arrival check (no ceiling latency)', async () => {
    // Reviewer's guard: the common non-cold-start path must NOT pay the patience budget.
    const { transport, calls } = makeFake({ landsAtMs: 0, submitOnEnter: true, label: 'warm' })
    const p = submitWithConfirm(transport, KEYS, opts())
    await vi.advanceTimersByTimeAsync(3_000)
    expect(await p).toBe('confirmed')
    // One read for clearComposer (it counts the composer's rows), then exactly one arrival check.
    expect(calls.capturesBeforeFirstEnter).toBe(2)
    expect(logs.join('\n')).not.toMatch(/never landed|re-typed/)
  })

  it('COLD slow-paint: text appears at 1050ms (past the OLD 2×150ms budget) → patient gate WAITS, then submits', async () => {
    // Load-bearing patience: the old gate checked at ~150ms and ~450ms only, both
    // NOT-LANDED here (lands at 1050ms) → it would bail "never landed" pre-Enter.
    // The patient gate keeps polling, sees it land, and submits. Shrinking the
    // arrival ceiling back to ~300ms (the mutation) turns this RED.
    const { transport, calls } = makeFake({ landsAtMs: 1050, submitOnEnter: true, label: 'cold' })
    const p = submitWithConfirm(transport, KEYS, opts())
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await p).toBe('confirmed')
    expect(calls.capturesBeforeFirstEnter).toBeGreaterThan(2) // patient beyond the old 2-check budget
    expect(calls.sendKey.filter((k) => k === 'C-u').length).toBe(1) // slow paint ≠ drop → NO re-type
    expect(logs.join('\n')).not.toMatch(/re-typed|never landed/)
  })

  it.each([
    ['the prompt never clears', 'unconfirmed'],
    ['the prompt later clears', 'confirmed'],
  ] as const)('only reads the pane when the composer disappears and %s', async (_scenario, expected) => {
    const { transport, calls } = makeFake({
      landsAtMs: 0,
      label: expected,
      paneAfterEnter: () => {
        if (Date.now() < 750) return 'UI redrawing'
        // Even a subsequent held frame cannot justify another Enter once the
        // state went missing. Later, a positive frame can still confirm.
        return expected === 'confirmed' && Date.now() >= 1500 ? STREAMING : LANDED
      },
    })
    const result = submitWithConfirm(transport, KEYS, opts({ deadlineMs: 4000 }))
    await vi.advanceTimersByTimeAsync(4000)
    expect(await result).toBe(expected)
    expect(calls.sendKey).toEqual(['C-u', 'Enter'])
    expect(calls.sendText).toBe(1)
  })

  it('GENUINE drop: text NEVER lands → re-types ONCE after the grace, then fails loud, never firing Enter', async () => {
    // Drop recovery: one C-u+re-type after RETYPE_GRACE_MS, then —
    // still nothing by the arrival deadline — returns false for requeue. A bare
    // Enter into a dead TUI would be wrong, so Enter must NEVER fire.
    const { transport, calls } = makeFake({ landsAtMs: null, label: 'drop' })
    const p = submitWithConfirm(transport, KEYS, opts())
    await vi.advanceTimersByTimeAsync(12_000)
    expect(await p).toBe('not-sent')
    expect(calls.sendText).toBe(2) // initial type + exactly one re-type
    expect(calls.sendKey.filter((k) => k === 'C-u').length).toBe(2) // initial clear + re-type clear
    expect(calls.sendKey).not.toContain('Enter') // no blind Enter into a dead TUI
    expect(logs.join('\n')).toMatch(/re-typed a dropped paste/)
    expect(logs.join('\n')).toMatch(/text never landed/)
  })

  it('CEILING: a landing LATER than the arrival deadline still fails (patience is bounded, not infinite)', async () => {
    // deadlineMs 6_000 → arrival ceiling max(6000-2500, 3000)=3500ms. Landing at
    // 5_000ms is past it → the gate gives up (bounded), returns false, no Enter.
    const { transport, calls } = makeFake({ landsAtMs: 5_000, submitOnEnter: true, label: 'ceiling' })
    const p = submitWithConfirm(transport, KEYS, opts({ deadlineMs: 6_000 }))
    await vi.advanceTimersByTimeAsync(6_000)
    expect(await p).toBe('not-sent')
    expect(calls.sendKey).not.toContain('Enter')
    expect(logs.join('\n')).toMatch(/text never landed/)
  })
})
