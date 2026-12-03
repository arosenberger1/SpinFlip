import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { sessionActivity } from '@lib/state'
import { isTerminalIdle, isPaneBusy, TERMINAL_IDLE_SECONDS, type PaneProbe } from '@lib/inject-readiness'
import { paneShowsTurnRunning } from '@lib/tmux-submit'

const fixture = (file: string) => fs.readFileSync(path.join(__dirname, 'fixtures', file), 'utf8')

const NOW = 1_780_000_000_000
let sess: string

// Hermetic capture-pane probe: returns scripted snapshots, never shells out to
// tmux. `sleep` is a no-op so the 400ms inter-snapshot wait doesn't slow tests.
function fakeProbe(snapshots: Array<string | null>): PaneProbe & { calls: number } {
  let i = 0
  const probe = {
    calls: 0,
    capturePane: async () => {
      probe.calls++
      const snap = snapshots[Math.min(i, snapshots.length - 1)]
      i++
      return snap
    },
    sleep: async () => {
      /* no-op */
    },
  }
  return probe
}

beforeEach(() => {
  sess = `inject-readiness-test-${crypto.randomBytes(8).toString('hex')}`
})

afterEach(() => {
  sessionActivity.delete(sess)
})

describe('isTerminalIdle (sync fast-path — POSITIVE/busy is trustworthy, idle is not)', () => {
  // NOTE: untracked⇒idle here is BY DESIGN. sessionActivity is only populated
  // while a dashboard client streams the pane, so an UNWATCHED busy pane reads
  // idle by this signal alone (the gateway-agent blind spot). The fix lives one layer up
  // in isPaneBusy, which PROBES via capture-pane on apparent-idle — see below.
  it('treats an untracked session as idle (fast-path only; isPaneBusy then probes)', () => {
    expect(isTerminalIdle(sess, NOW)).toBe(true)
  })

  it('is busy while terminal output is recent', () => {
    sessionActivity.set(sess, NOW)
    expect(isTerminalIdle(sess, NOW)).toBe(false)
  })

  it('is idle once output is older than the threshold', () => {
    sessionActivity.set(sess, NOW - (TERMINAL_IDLE_SECONDS + 1) * 1000)
    expect(isTerminalIdle(sess, NOW)).toBe(true)
  })
})

describe('Claude running-turn lines', () => {
  it('matches every live spinner glyph captured from a real agent (* · ✢ ✶ ✻ ✽ ✳)', () => {
    // The spinner animates through this whole set frame-to-frame — anchoring to a
    // narrow class (just [✳·]) would UNDER-match most frames → typed mid-turn.
    for (const g of ['*', '·', '✢', '✶', '✻', '✽', '✳']) {
      expect(paneShowsTurnRunning('claude', `${g} Frolicking… (14s · ↓ 531 tokens · thinking)`)).toBe(true)
    }
  })

  it('matches the indented live footer line and the ⎿ Running seam indicator', () => {
    expect(paneShowsTurnRunning('claude', '  · Vibing… (2m 6s · ↓ 7.9k tokens)')).toBe(true)
    expect(paneShowsTurnRunning('claude', '  ⎿  Running…')).toBe(true)
  })

  it('matches token-timer / esc-hint / [N/N] when on a spinner-glyph line (glyph-variant net)', () => {
    expect(paneShowsTurnRunning('claude', '✻ Forming… (esc to interrupt)')).toBe(true)
    expect(paneShowsTurnRunning('claude', '✶ Thinking… [12/418]')).toBe(true)
    expect(paneShowsTurnRunning('claude', '✽ Undulating… (24s · ↑ 1.2k tokens)')).toBe(true)
    expect(paneShowsTurnRunning('claude', '✻  (esc to interrupt · 5s)')).toBe(true) // glyph line, no gerund word
  })

  it('does NOT match an idle Claude status bar (false-positive guard)', () => {
    expect(paneShowsTurnRunning('claude', 'dev-team-role | 1 unread')).toBe(false)
    expect(paneShowsTurnRunning('claude', 'Opus 4.8 (1M context) | ctx 31% | $31.36')).toBe(false)
    expect(paneShowsTurnRunning('claude', '⏵⏵ bypass permissions on (shift+tab to cycle)')).toBe(false)
    expect(paneShowsTurnRunning('claude', '❯ ')).toBe(false)
  })

  it('does NOT match busy tokens quoted MID-LINE in body prose (anchoring, not region)', () => {
    expect(paneShowsTurnRunning('claude', 'the spinner showed · Vibing… while it ran')).toBe(false)
    expect(paneShowsTurnRunning('claude', 'press esc to interrupt to stop')).toBe(false)
    expect(paneShowsTurnRunning('claude', '● discussing how "↓ 7.9k tokens" renders')).toBe(false)
    // a "●" response bullet that starts with a gerund — no immediate ellipsis
    expect(paneShowsTurnRunning('claude', '● Running the migration now and then testing')).toBe(false)
  })

  it('PR-REVIEW-AGENT CASE: a busy-quoting body line IMMEDIATELY above the idle footer → false', () => {
    // The dangerous case the region-only fix missed: tail-8 INCLUDES this body
    // line, so only structural ANCHORING (not the window) can reject it. The "●"
    // response bullet is outside the spinner class, and the busy tokens are mid-line.
    const pane = [
      'earlier response text',
      '● Then I checked "· Vibing…" and "↓ 7.9k tokens", esc to interrupt, step [1/418]',
      '────────────────────',
      '❯ ',
      '────────────────────',
      '  dev-team-role | 0 unread',
      '  Opus 4.8 (1M context) | ctx 31% | $1.00',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
    ].join('\n')
    expect(paneShowsTurnRunning('claude', pane)).toBe(false)
  })

  it('FLOATING OFFSET: catches the spinner at any depth (-7/-9/-11/-13), not just clean -7', () => {
    // The defect a fixed tail-N window had: a transient feedback prompt / Tip line
    // / interior blanks FLOAT the spinner up (measured -7/-9/-11 on real panes), so
    // a windowed match slices it out → typed mid-turn. Full-pane + anchoring catches it
    // anywhere. Reproduces the lead's -11 capture (feedback-prompt layout).
    const chrome = [
      '────────────────────',
      '❯ ',
      '────────────────────',
      '  agent | 0 unread',
      '  Opus 4.8 (1M context) | ctx 31% | $1.00',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
    ]
    for (const padAbove of [0, 2, 4, 6]) {
      // transient feedback prompt + blanks that push the spinner up out of any tail-N
      const filler = Array(padAbove).fill('● How is Claude doing this session?')
      const pane = ['streamed response text', '✢ Discombobulating… (1m 18s · ↓ 1.6k tokens)', ...filler, ...chrome].join('\n')
      expect(paneShowsTurnRunning('claude', pane)).toBe(true) // spinner now at offset -(padAbove+6): -6,-8,-10,-12
    }
  })

  it('a real busy footer matches regardless of trailing blank padding', () => {
    expect(paneShowsTurnRunning('claude', ['response text', '✶ Frolicking… (18s · ↓ 531 tokens · thinking)', '', '', ''].join('\n'))).toBe(true)
  })

  it('accepted residual: a pane literally DISPLAYING a captured footer line reads busy (safe over-defer)', () => {
    // e.g. this very session showing a captured spinner line at line-start — over-
    // defer is the SAFE direction (nothing typed mid-turn, no auto-approve); the notice is retried.
    expect(paneShowsTurnRunning('claude', '✢ Discombobulating… (1m 18s · ↓ 1.6k tokens)')).toBe(true)
  })
})

describe('isPaneBusy (client-independent probe — closes the unwatched-pane blind spot)', () => {
  const BUSY_PANE = ['❯ run it\n● working\n· Vibing… (1m 2s · ↑ 3.1k tokens)']
  const IDLE_PANE = ['❯ \nOpus 4.8 (1M context) | ctx 31% | $31.36\n⏵⏵ bypass permissions on']

  it('fast-path: recent tracked output is busy WITHOUT a capture-pane call', async () => {
    sessionActivity.set(sess, NOW)
    const probe = fakeProbe(IDLE_PANE)
    expect(await isPaneBusy(sess, 'claude', NOW, probe)).toBe(true)
    expect(probe.calls).toBe(0) // short-circuited, no probe
  })

  it('GATEWAY-AGENT CASE: untracked (apparent-idle) but capture shows busy footer -> BUSY', async () => {
    const probe = fakeProbe(BUSY_PANE)
    expect(await isPaneBusy(sess, 'claude', NOW, probe)).toBe(true)
    expect(probe.calls).toBe(1) // footer match on first capture, no second capture/delay
  })

  it('harness-agnostic: footer-less but two snapshots differ -> BUSY (live output)', async () => {
    const probe = fakeProbe(['frame one of output', 'frame two of output'])
    expect(await isPaneBusy(sess, 'claude', NOW, probe)).toBe(true)
    expect(probe.calls).toBe(2)
  })

  it.each([
    ['claude', 'claude-prompts/negative-busy.txt', 'claude-prompts/negative-idle.txt'],
    ['codex', 'codex-prompts/negative-busy.txt', 'codex-prompts/negative-idle.txt'],
    ['cursor', 'cursor-prompts/negative-working.txt', 'cursor-prompts/negative-idle.txt'],
  ] as const)('recognizes captured %s busy and idle panes without tracked activity', async (program, busy, idle) => {
    const busyProbe = fakeProbe([fixture(busy)])
    expect(await isPaneBusy(sess, program, NOW, busyProbe)).toBe(true)
    expect(busyProbe.calls).toBe(1)
    expect(await isPaneBusy(sess, program, NOW, fakeProbe([fixture(idle)]))).toBe(false)
  })

  it('genuine idle: footer-less and two identical snapshots -> NOT busy', async () => {
    const probe = fakeProbe([IDLE_PANE[0], IDLE_PANE[0]])
    expect(await isPaneBusy(sess, 'claude', NOW, probe)).toBe(false)
  })

  it('non-capturable pane (session gone) -> NOT busy', async () => {
    const probe = fakeProbe([null])
    expect(await isPaneBusy(sess, 'claude', NOW, probe)).toBe(false)
  })
})
