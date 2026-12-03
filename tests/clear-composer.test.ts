/**
 * clearComposer: `C-u` in claude, codex and cursor-agent deletes back to the start
 * of the current screen row only (checked live 2026-11-30). A wrapped prompt loses
 * one row per press; a multi-line one needs a second press per line for the line
 * break. One press used to be all the clear got, so the rest stayed and the next
 * text was appended to it.
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { clearComposer, composerRows, submitWithConfirm, type Transport } from '@lib/tmux-submit'

const fx = (name: string) => fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-submit', name), 'utf8')
const BORDER = '─'.repeat(60)

/**
 * A claude composer as rows, with the row-at-a-time `C-u` measured live: a non-empty
 * row that continues a wrapped line disappears; a non-empty row that starts a line
 * is emptied; an empty row (a line break) is removed.
 */
class ClaudeComposer {
  rows: { text: string; wrap: boolean }[] = [{ text: '', wrap: false }]
  presses = 0

  type(text: string, width = 30) {
    text.split('\n').forEach((line, i) => {
      if (i > 0) this.rows.push({ text: '', wrap: false })
      for (const ch of line) {
        const last = this.rows[this.rows.length - 1]
        if (last.text.length >= width) this.rows.push({ text: ch, wrap: true })
        else last.text += ch
      }
    })
  }

  ctrlU() {
    this.presses++
    const last = this.rows[this.rows.length - 1]
    if (last.text !== '') {
      if (last.wrap) this.rows.pop()
      else last.text = ''
    } else if (this.rows.length > 1) {
      this.rows.pop()
    }
  }

  text(): string {
    return this.rows.map((r, i) => (i > 0 && !r.wrap ? '\n' : '') + r.text).join('')
  }

  pane(): string {
    const body = this.rows.map((r, i) => (i === 0 ? `❯ ${r.text}` : `  ${r.text}`))
    return ['  ● earlier turn', BORDER, ...body, BORDER, '  alice | 0 unread'].join('\n')
  }

  transport(): Transport {
    return {
      targetLabel: 'test/clear',
      sendText: async (keys) => this.type(keys),
      sendKey: async (key) => {
        if (key === 'C-u') this.ctrlU()
        if (key === 'Enter') this.rows = [{ text: '', wrap: false }]
      },
      capturePane: async () => this.pane(),
    }
  }
}

describe('composerRows', () => {
  it('counts the marker row and its continuation rows (real captures)', () => {
    expect(composerRows('claude', fx('head-visible-unsent.txt'))).toBe(5)
    expect(composerRows('claude', fx('collapse-single-line-unsent.txt'))).toBe(1)
  })

  it('keeps an empty line inside a bordered composer, ignores blank rows below an unbordered one', () => {
    expect(composerRows('claude', ['❯ line one', '', BORDER].join('\n'))).toBe(2)
    // codex draws no border: the pane's empty bottom rows aren't input.
    expect(composerRows('claude', ['› line one', '  line two', '', '', ''].join('\n'))).toBe(2)
  })

  it('is 0 with no composer, and counts cursor rows inside its box', () => {
    expect(composerRows('claude', 'just output\n')).toBe(0)
    const box = ['▄'.repeat(40), ' → line one', '   line two', '▀'.repeat(40), '  model'].join('\n')
    expect(composerRows('cursor', box)).toBe(2)
  })
})

describe('clearComposer', () => {
  it('empties a wrapped prompt', async () => {
    const c = new ClaudeComposer()
    c.type('You are alice. Work in /home/user/project and wait for the lead.')
    expect(c.rows.length).toBeGreaterThan(2)
    await clearComposer(c.transport(), 'claude', 1)
    expect(c.text()).toBe('')
  })

  it('empties a multi-line prompt, line breaks included', async () => {
    const c = new ClaudeComposer()
    c.type('line one\nline two\nline three is here')
    await clearComposer(c.transport(), 'claude', 1)
    expect(c.text()).toBe('')
  })

  it('empties a composer taller than one round can clear', async () => {
    const c = new ClaudeComposer()
    c.type(Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n'))
    await clearComposer(c.transport(), 'claude', 1)
    expect(c.text()).toBe('')
  })

  it('presses once for a one-row composer', async () => {
    const c = new ClaudeComposer()
    c.type('short')
    await clearComposer(c.transport(), 'claude', 1)
    expect(c.text()).toBe('')
    expect(c.presses).toBe(1)
  })

  it('stops after one round when the rows below the marker are not input', async () => {
    // An unbordered composer (codex, the fake CLI) with output under it: C-u can't
    // remove those rows, so a second round would only press into them again.
    const pane = ['fake-agent ready', '› /exit', 'user@host:/home/user/project$'].join('\n')
    const keys: string[] = []
    let captures = 0
    await clearComposer(
      {
        targetLabel: 'test/no-progress',
        sendText: async () => {},
        sendKey: async (k) => void keys.push(k),
        capturePane: async () => (captures++, pane),
      },
      'claude',
      1,
    )
    expect(keys).toEqual(['C-u', 'C-u', 'C-u', 'C-u'])
    expect(captures).toBe(2)
  })

  it('a single C-u (the old clear) leaves most of a multi-line entry behind', () => {
    const c = new ClaudeComposer()
    c.type('line one\nline two\nline three is here')
    c.ctrlU()
    expect(c.text()).toBe('line one\nline two\n')
  })

  it('submitWithConfirm types into an empty composer even with leftover text in it', async () => {
    const c = new ClaudeComposer()
    c.type('half-typed operator note\nsecond line of it')
    const keys = 'You are alice. Wait for the lead.'
    const typed: string[] = []
    const t = c.transport()
    const ok = await submitWithConfirm(
      {
        ...t,
        sendKey: async (key) => {
          if (key === 'Enter') typed.push(c.text())
          await t.sendKey(key)
        },
      },
      keys,
      { program: 'claude', deadlineMs: 4000, arrivalBackoffsMs: [10], backoffsMs: [10], reactMs: 1 },
    )
    expect(ok).toBe('confirmed')
    expect(typed[0]).toBe(keys) // exactly our text was submitted, nothing appended to the leftovers
  })
})
