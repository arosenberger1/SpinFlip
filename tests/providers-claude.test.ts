import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { claudeProvider } from '@lib/providers/claude'
import { paneHasBlockingPrompt } from '@lib/providers'
import type { Agent } from '@shared/types'
import { getConfig } from '@lib/config'

const agent = (over: Partial<Agent> = {}): Agent => ({
  id: 'x',
  name: 'alice',
  provider: 'claude',
  workingDirectory: '/w',
  createdAt: 't',
  updatedAt: 't',
  ...over,
})

const FIXTURES = path.join(__dirname, 'fixtures', 'claude-prompts')
const fixture = (f: string) => fs.readFileSync(path.join(FIXTURES, f), 'utf8')

describe('claude adapter', () => {
  // Every launch starts with --settings carrying SpinFlip's status line (this session only).
  const base = () => claudeProvider.buildCommand(agent()).slice(0, 3)

  it('buildCommand with no options', () => {
    expect(claudeProvider.buildCommand(agent())).toEqual(base())
    const [bin, flag, json] = base()
    expect([bin, flag]).toEqual(['claude', '--settings'])
    expect(JSON.parse(json)).toEqual({
      statusLine: { type: 'command', command: `node '${path.join(getConfig().repoRoot, 'bin', 'spinflip-statusline.mjs')}'`, padding: 0 },
    })
  })

  it('buildCommand with every option', () => {
    expect(claudeProvider.buildCommand(agent({ model: 'opus', permissionMode: 'acceptEdits', cliArgs: '--add-dir "/a b" --verbose' }))).toEqual([
      ...base(),
      '--model',
      'opus',
      '--permission-mode',
      'acceptEdits',
      '--add-dir',
      '/a b',
      '--verbose',
    ])
  })

  it('exits with /exit then Enter', () => {
    expect(claudeProvider.exitSequence).toEqual([{ text: '/exit' }, { key: 'Enter' }])
  })
})

describe('claude blocking prompts (captured from Claude Code 2.1.331)', () => {
  const prompts = fs.readdirSync(FIXTURES).filter((f) => !f.startsWith('negative-'))
  const negatives = fs.readdirSync(FIXTURES).filter((f) => f.startsWith('negative-'))

  it('has the expected fixtures', () => {
    expect(prompts.sort()).toEqual(['permission-bash.txt', 'permission-write.txt', 'question.txt', 'trust-folder.txt'])
    expect(negatives.length).toBeGreaterThanOrEqual(2)
  })

  it.each(prompts)('detects the open prompt in %s', (f) => {
    expect(paneHasBlockingPrompt(claudeProvider, fixture(f))).toBe(true)
  })

  it.each(negatives)('does not flag %s', (f) => {
    expect(paneHasBlockingPrompt(claudeProvider, fixture(f))).toBe(false)
  })

  it('does not flag a prompt once the status line is back at the bottom', () => {
    const answered = `${fixture('permission-write.txt')}\n${'─'.repeat(40)}\n❯ \n${'─'.repeat(40)}\n  ⏸ manual mode on\n`
    expect(paneHasBlockingPrompt(claudeProvider, answered)).toBe(false)
  })
})
