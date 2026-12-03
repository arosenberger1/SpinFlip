/**
 * Claude's paste-collapse blinds the arrival gate.
 *
 * A large paste renders as `[Pasted text #N +M lines]`, replacing EVERY character
 * of the payload. `claudeHoldsText` proved arrival by scraping for the payload's
 * first/last 22 chars, so arrival was never proven → Enter was never pressed → the
 * gate re-typed the payload at the 2s grace and reported a delivery failure it had
 * itself caused.
 *
 * ── WHY THIS FILE EXISTS IN THIS SHAPE ────────────────────────────────────────
 * This fix LOOSENS an arrival check, so the dangerous failure mode is not the old
 * bug — it is a gate that now passes on everything, converting a loud false failure
 * into a SILENTLY LOST MESSAGE. Every assertion below is therefore paired: the
 * placeholder case must go TRUE *and* the nothing-landed case must stay FALSE.
 *
 * THE DISCRIMINATOR, stated once: arrival is proven by a paste placeholder found in
 * the LIVE-COMPOSER BLOCK. "Nothing landed" leaves that block EMPTY — there is no
 * placeholder to find — which is what separates it from "collapsed paste that
 * landed". The `nothing-landed` and `killed-pane` cases below are the positive
 * control; if a mutation makes the placeholder match unconditional, they go RED.
 *
 * FIXTURES ARE REAL CAPTURES, not hand-written: taken from claude 2.1.215 under
 * tmux 3.3a, driven through the production typing path (`tmux send-keys -l`, the
 * same call makeHostTransport.sendText makes). Only the mesh identity footer was
 * redacted, per public-repo hygiene. See tests/fixtures/claude-submit/collapse-*.txt.
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { composerHoldsText, isSubmitConfirmed, composerHeadSlice, composerTailSlice, submitWithConfirm, type Transport } from '@lib/tmux-submit'

const fx = (name: string) => fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-submit', name), 'utf8')

/** The EXACT payload that produced collapse-placeholder-unsent.txt. */
const PAYLOAD_LINES = [
  'HEAD-SENTINEL-435 please ignore, this is a rendering capture.',
  ...Array.from({ length: 120 }, (_, i) => `Line ${String(i + 1).padStart(3, '0')}: filler content for the paste-collapse capture fixture.`),
  'TAIL-SENTINEL-435 end of capture payload.',
]
const KEYS = PAYLOAD_LINES.join('\n')

const PLACEHOLDER_PANE = fx('collapse-placeholder-unsent.txt')
const NOTHING_LANDED_PANE = fx('collapse-empty-composer-nothing-landed.txt')
const POST_TURN_PANE = fx('collapse-echo-above-empty-composer.txt')

describe('the collapse actually erases the payload (fixture ground truth)', () => {
  it('the collapsed pane contains NEITHER the head NOR the tail slice', () => {
    // This is the mechanism of the bug. If claude ever stops collapsing, this
    // fails and the rest of the file is testing a scenario that no longer exists.
    expect(PLACEHOLDER_PANE).not.toContain(composerHeadSlice(KEYS))
    expect(PLACEHOLDER_PANE).not.toContain(composerTailSlice(KEYS))
    expect(PLACEHOLDER_PANE).toMatch(/\[Pasted text #\d+ \+\d+ lines\]/)
  })

  it('the placeholder +M equals the payload NEWLINE count (not gated on, but tracked)', () => {
    // We deliberately do NOT gate arrival on this number: an off-by-one in claude's
    // counting would silently stop proving arrival (Enter never pressed). Asserting
    // it here means a rendering change surfaces as a RED test instead of as withheld
    // submits in production. 122 lines => 121 newlines => "+121 lines".
    const m = PLACEHOLDER_PANE.match(/\[Pasted text #\d+ \+(\d+) lines\]/)
    expect(m).not.toBeNull()
    expect(Number(m![1])).toBe(KEYS.split('\n').length - 1)
    expect(Number(m![1])).toBe(121)
  })

  it('a SUBMITTED payload is echoed EXPANDED — the placeholder is composer-only', () => {
    // Why the placeholder cannot masquerade as a prior-turn echo: after submit the
    // transcript shows literal text, so no placeholder survives above the composer.
    expect(POST_TURN_PANE).not.toMatch(/Pasted text/)
    expect(POST_TURN_PANE).toContain('Filler 059')
  })
})

describe('arrival: placeholder proves arrival, emptiness does NOT', () => {
  // THE FIX. Pre-fix this was false → Enter never pressed.
  it('composerHoldsText: TRUE on a collapsed placeholder in the live composer', () => {
    expect(composerHoldsText('claude', PLACEHOLDER_PANE, KEYS)).toBe(true)
  })

  // ── POSITIVE CONTROL ────────────────────────────────────────────────────────
  // Nothing landed: a pristine composer. A mutation that makes the placeholder
  // match unconditional (e.g. `return true`, or testing the whole pane rather than
  // the live-composer block) turns THIS red.
  it('composerHoldsText: FALSE when nothing landed (pristine composer)', () => {
    expect(NOTHING_LANDED_PANE).not.toMatch(/Pasted text/)
    expect(composerHoldsText('claude', NOTHING_LANDED_PANE, KEYS)).toBe(false)
  })

  it('composerHoldsText: FALSE on a dead/killed pane (empty capture)', () => {
    // capturePane returns '' when the pane is gone mid-send.
    expect(composerHoldsText('claude', '', KEYS)).toBe(false)
    expect(composerHoldsText('claude', '   \n  \n', KEYS)).toBe(false)
  })

  it('composerHoldsText: FALSE when the placeholder is ABOVE the live composer', () => {
    // Echo-safety, structural rather than empirical. Claude 2.1.215 does not render
    // placeholders in the transcript (asserted above), but the match is scoped to the
    // live-composer block so it would stay correct if a future version did. A mutation
    // that scans the whole pane instead of the bottom-most-marker block turns this RED.
    const echoAbove = [
      '  ❯ [Pasted text #1 +121 lines]', // a stale echo ABOVE
      '',
      '● OK',
      '────────────────────────────────',
      '❯ ', // the LIVE composer, empty
      '────────────────────────────────',
      '  agent@example.local | 0 unread',
    ].join('\n')
    expect(composerHoldsText('claude', echoAbove, KEYS)).toBe(false)
  })

  it('composerHoldsText: still TRUE for a NON-collapsed literal paste (no regression)', () => {
    // The tail-scroll match must keep working — the placeholder match
    // is strictly additive.
    const LEGACY_KEYS =
      'You are the review agent for this repository. Read the current diff, run the ' +
      'full unit test suite and the type checker, confirm the build is clean, then ' +
      'summarize any failures with file and line references and hand the result back ' +
      'to the coordinator for triage. Report only verified findings.'
    expect(composerHoldsText('claude', fx('mode3-headscroll-unsent.txt'), LEGACY_KEYS)).toBe(true)
    expect(composerHoldsText('claude', fx('head-visible-unsent.txt'), LEGACY_KEYS)).toBe(true)
  })
})

describe('single-line paste collapse: `[Pasted text #N]` with no line count', () => {
  // Real capture (claude 2.1.331 / tmux 3.4, 120x30) of exactly this payload typed
  // with `tmux send-keys -l`. One line, so claude prints no `+M lines`. Before the fix
  // the placeholder pattern required the count, arrival was never proven and Enter
  // was never pressed: a long start prompt sat unsent and wake gave needs-attention.
  const SINGLE_KEYS = [
    'HEAD-SENTINEL-1LINE please ignore, this is a rendering capture.',
    ...Array.from({ length: 14 }, (_, i) => `Clause ${String(i + 1).padStart(2, '0')} is filler content for the single-line paste capture.`),
    'TAIL-SENTINEL-1LINE end of capture payload.',
  ].join(' ')
  const SINGLE_PANE = fx('collapse-single-line-unsent.txt')

  it('the capture shows only the bare placeholder (ground truth)', () => {
    expect(SINGLE_KEYS).not.toContain('\n')
    expect(SINGLE_PANE).toMatch(/\[Pasted text #1\]/)
    expect(SINGLE_PANE).not.toMatch(/Pasted text #\d+ \+/)
    expect(SINGLE_PANE).not.toContain(composerHeadSlice(SINGLE_KEYS))
    expect(SINGLE_PANE).not.toContain(composerTailSlice(SINGLE_KEYS))
  })

  it('composerHoldsText: TRUE, so arrival is proven', () => {
    expect(composerHoldsText('claude', SINGLE_PANE, SINGLE_KEYS)).toBe(true)
  })

  it('isSubmitConfirmed: FALSE while it sits unsent', () => {
    expect(isSubmitConfirmed('claude', SINGLE_PANE, SINGLE_KEYS, true)).toBe(false)
  })

  it('submitWithConfirm presses Enter and confirms once the composer clears', async () => {
    let pane = SINGLE_PANE
    const keys: string[] = []
    const t: Transport = {
      targetLabel: 'test/single-line',
      async sendText() {},
      async sendKey(key) {
        keys.push(key)
        if (key === 'Enter') pane = POST_TURN_PANE
      },
      async capturePane() {
        return pane
      },
    }
    const ok = await submitWithConfirm(t, SINGLE_KEYS, { program: 'claude', deadlineMs: 4000, arrivalBackoffsMs: [10], backoffsMs: [10], reactMs: 5 })
    expect(keys).toContain('Enter')
    expect(ok).toBe('confirmed')
  })
})

describe('submit confirmation must not go vacuously green', () => {
  // THE LATENT TRAP THIS FIX ALSO CLOSES. Pre-fix, holdsText was false for a
  // collapsed paste sitting UNSENT, so claude's clearedFallback
  // (arrivalProven && !holdsText) reported SUBMITTED for a prompt never sent.
  // Verified true against this exact fixture before the fix.
  it('isSubmitConfirmed: FALSE while a collapsed paste sits UNSENT in the composer', () => {
    expect(isSubmitConfirmed('claude', PLACEHOLDER_PANE, KEYS, /* arrivalProven */ true)).toBe(false)
  })

  it('isSubmitConfirmed: TRUE once the composer is cleared (the paste really went)', () => {
    expect(POST_TURN_PANE).toMatch(/❯\s*$/m)
    expect(isSubmitConfirmed('claude', POST_TURN_PANE, KEYS, true)).toBe(true)
  })

  it('isSubmitConfirmed: FALSE on an empty capture regardless of arrivalProven', () => {
    expect(isSubmitConfirmed('claude', '', KEYS, true)).toBe(false)
  })
})

describe('the arrival gate never re-types a collapsed paste', () => {
  /** Transport stub that always shows the collapsed-placeholder pane. */
  function stubTransport(pane: string) {
    const sent: Array<{ kind: 'text' | 'key'; value: string }> = []
    const t: Transport = {
      targetLabel: 'test/435',
      async sendText(keys) {
        sent.push({ kind: 'text', value: keys })
      },
      async sendKey(key) {
        sent.push({ kind: 'key', value: key })
      },
      async capturePane() {
        return pane
      },
    }
    return { t, sent }
  }

  // FIX DIRECTION 3, asserted explicitly rather than left implicit in the predicate.
  it('does NOT re-type when a placeholder is present (the text DID land)', async () => {
    const { t, sent } = stubTransport(PLACEHOLDER_PANE)
    await submitWithConfirm(t, KEYS, {
      program: 'claude',
      deadlineMs: 4000,
      arrivalBackoffsMs: [10],
      backoffsMs: [10],
      reactMs: 5,
    })
    // Exactly ONE payload typing: the initial one. A re-type would appear as a
    // second text send of the same payload (and a second C-u).
    const payloadSends = sent.filter((s) => s.kind === 'text' && s.value === KEYS)
    expect(payloadSends).toHaveLength(1)
    expect(sent.filter((s) => s.kind === 'key' && s.value === 'C-u')).toHaveLength(1)
  })

  it('DOES re-type when nothing landed (drop recovery still works)', async () => {
    // The complement — proves the previous assertion is about the placeholder and
    // not about re-typing having been disabled outright.
    const { t, sent } = stubTransport(NOTHING_LANDED_PANE)
    await submitWithConfirm(t, KEYS, {
      program: 'claude',
      deadlineMs: 6000,
      arrivalBackoffsMs: [10],
      backoffsMs: [10],
      reactMs: 5,
    })
    expect(sent.filter((s) => s.kind === 'text' && s.value === KEYS).length).toBeGreaterThanOrEqual(2)
  })

  it('reports not-sent when a collapsed paste stays held after Enter retries', async () => {
    // End-to-end through the gate: arrival is proven (so Enter fires, which the
    // placeholder match made possible), but the pane never changes, so the loop must NOT claim success.
    const { t, sent } = stubTransport(PLACEHOLDER_PANE)
    const ok = await submitWithConfirm(t, KEYS, {
      program: 'claude',
      deadlineMs: 4000,
      arrivalBackoffsMs: [10],
      backoffsMs: [10, 10],
      reactMs: 5,
    })
    expect(sent.filter((s) => s.kind === 'key' && s.value === 'Enter')).toHaveLength(2)
    expect(ok).toBe('not-sent')
  })

  it('confirms when the composer clears after Enter', async () => {
    let pane = PLACEHOLDER_PANE
    const t: Transport = {
      targetLabel: 'test/435',
      async sendText() {},
      async sendKey(key) {
        if (key === 'Enter') pane = POST_TURN_PANE
      },
      async capturePane() {
        return pane
      },
    }
    const ok = await submitWithConfirm(t, KEYS, {
      program: 'claude',
      deadlineMs: 4000,
      arrivalBackoffsMs: [10],
      backoffsMs: [10],
      reactMs: 5,
    })
    expect(ok).toBe('confirmed')
  })
})
