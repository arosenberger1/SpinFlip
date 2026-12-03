/**
 * Claude's fullscreen renderer (2.1.332, `/tui fullscreen` or CLAUDE_CODE_NO_FLICKER=1)
 * caps the composer's height in a short terminal and scrolls it to the cursor: the top
 * border becomes `─── ↑ N more ───` and the `❯` line is hidden. A browser terminal
 * attached at 107x20 was enough. The predicates looked only for the `❯` line, so the
 * wake prompt was never seen to arrive, Enter was never pressed, and the 2 s re-type
 * was appended to the first copy (`↑ 8 more`, exactly as reported).
 *
 * Fixtures are real captures (claude 2.1.332 / tmux 3.4, 107x20, CLAUDE_CODE_NO_FLICKER=1)
 * of this exact prompt typed with `tmux send-keys -l`; only the working directory was
 * replaced.
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { clearComposer, composerHeadSlice, composerHoldsText, composerRows, isSubmitConfirmed, submitWithConfirm, type Transport } from '@lib/tmux-submit'
import { DEFAULT_START_PROMPT } from '@shared/constants'
import { BRIEF_LINE } from '@lib/memory-wake'

const fx = (name: string) => fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-submit', name), 'utf8')
const KEYS =
  BRIEF_LINE +
  ' ' +
  DEFAULT_START_PROMPT.replace(/\$\{agentName\}/g, 'pike')
    .replace(/\$\{teams\}/g, 'dev')
    .replace(/\$\{workingDirectory\}/g, '/home/user/project')

const SCROLLED = fx('fullscreen-scrolled-unsent.txt') // ↑ 2 more: the ❯ line is hidden
const TWO_COPIES = fx('fullscreen-two-copies.txt') // ↑ 8 more: the reported state
const CURSOR_UP = fx('fullscreen-cursor-up.txt') // ↓ 2 more: the ❯ line shows, the end doesn't
const EMPTY = fx('fullscreen-empty-composer.txt')

describe('fullscreen renderer: the captures (ground truth)', () => {
  it('hide the ❯ line behind a scroll border', () => {
    expect(SCROLLED).toMatch(/^─── ↑ 2 more ─+$/m)
    expect(SCROLLED).not.toContain(composerHeadSlice(KEYS))
    expect(SCROLLED).not.toMatch(/^❯ /m)
    expect(TWO_COPIES).toMatch(/^─── ↑ 8 more ─+$/m)
    expect(CURSOR_UP).toMatch(/^─── ↓ 2 more ─+$/m)
  })
})

describe('fullscreen renderer: arrival and submit confirmation', () => {
  it('composerHoldsText: TRUE when the ❯ line is scrolled away (the tail shows)', () => {
    expect(composerHoldsText('claude', SCROLLED, KEYS)).toBe(true)
    expect(composerHoldsText('claude', TWO_COPIES, KEYS)).toBe(true)
  })

  it('composerHoldsText: TRUE when the end is scrolled away (the head shows)', () => {
    expect(composerHoldsText('claude', CURSOR_UP, KEYS)).toBe(true)
  })

  it('composerHoldsText: FALSE on an empty composer (positive control)', () => {
    expect(composerHoldsText('claude', EMPTY, KEYS)).toBe(false)
  })

  it('isSubmitConfirmed: FALSE while the scrolled prompt sits unsent', () => {
    expect(isSubmitConfirmed('claude', SCROLLED, KEYS, true)).toBe(false)
  })

  it('submitWithConfirm presses Enter and confirms once the composer is empty', async () => {
    let pane = SCROLLED
    const keys: string[] = []
    const t: Transport = {
      targetLabel: 'test/fullscreen',
      async sendText() {},
      async sendKey(key) {
        keys.push(key)
        if (key === 'Enter') pane = EMPTY
      },
      async capturePane() {
        return pane
      },
    }
    const ok = await submitWithConfirm(t, KEYS, { program: 'claude', deadlineMs: 4000, arrivalBackoffsMs: [10], backoffsMs: [10], reactMs: 5 })
    expect(keys).toContain('Enter')
    expect(ok).toBe('confirmed')
  })
})

describe('fullscreen renderer: clearing', () => {
  it('composerRows counts the hidden rows too', () => {
    expect(composerRows('claude', SCROLLED)).toBe(7) // 5 shown + 2 above
    expect(composerRows('claude', TWO_COPIES)).toBe(13) // 5 shown + 8 above
    expect(composerRows('claude', CURSOR_UP)).toBe(7) // 5 shown + 2 below
    expect(composerRows('claude', EMPTY)).toBe(1)
  })

  it('clearComposer presses enough to empty a scrolled composer', async () => {
    const keys: string[] = []
    let pane = TWO_COPIES
    await clearComposer(
      {
        targetLabel: 'test/fullscreen-clear',
        sendText: async () => {},
        sendKey: async (k) => {
          keys.push(k)
          if (keys.length >= 26) pane = EMPTY
        },
        capturePane: async () => pane,
      },
      'claude',
      1,
    )
    // Twice per row, hidden rows included (26), then one press on the composer it re-reads as empty.
    expect(keys.filter((k) => k === 'C-u')).toHaveLength(27)
  })
})
