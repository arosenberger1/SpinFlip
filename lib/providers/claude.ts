/**
 * Claude Code adapter.
 *
 * Checked against Claude Code 2.1.331 (`claude --help`, 2026-11-24):
 *   --model <model>            alias (fable, opus, sonnet) or full model name
 *   --permission-mode <mode>   acceptEdits | auto | bypassPermissions | manual | dontAsk | plan
 *   --settings <file-or-json>  extra settings for this session only
 * Graceful exit: type `/exit`, then Enter.
 *
 * Status line: `--settings` sets SpinFlip's statusLine command for this session
 * only (lib/providers/statusline.ts); the user's ~/.claude/settings.json is untouched.
 *
 * The first-run "trust this folder" prompt is never answered automatically: wake
 * times out waiting for the composer and marks the agent `needs-attention`.
 */
import type { Agent } from '@shared/types'
import { splitArgs } from '@lib/shell'
import type { ProviderAdapter } from './types'
import { statusLineCommand } from './statusline'

/**
 * Blocking prompts, from captures in tests/fixtures/claude-prompts/. Each one is
 * anchored to the prompt's own footer as the LAST line of the pane (`$`, no `m`
 * flag): while a selection prompt is open, Claude hides the composer and status
 * line, so the footer is at the bottom; once it's answered, the status line is
 * back at the bottom and nothing matches.
 */
export const CLAUDE_BLOCKING_PROMPTS: RegExp[] = [
  // Tool permission (file write, shell command, …): numbered options, then this footer.
  /\n[ \t]*(?:❯ )?1\. Yes\b[\s\S]*\n[ \t]*Esc to cancel · Tab to amend$/,
  // AskUserQuestion-style multiple choice.
  /\n[ \t]*(?:❯ )?1\. [^\n]+\n[\s\S]*\n[ \t]*Enter to select · ↑\/↓ to navigate · Esc to cancel$/,
  // First-run workspace trust.
  /\n[ \t]*(?:❯ )?Yes, I trust this folder\n\s*Enter to confirm · Esc to cancel$/,
]

export const claudeProvider: ProviderAdapter = {
  id: 'claude',
  binary: 'claude',
  buildCommand(agent: Agent): string[] {
    const argv = ['claude', '--settings', JSON.stringify({ statusLine: { type: 'command', command: statusLineCommand(), padding: 0 } })]
    if (agent.model) argv.push('--model', agent.model)
    if (agent.permissionMode) argv.push('--permission-mode', agent.permissionMode)
    argv.push(...splitArgs(agent.cliArgs))
    return argv
  },
  programKind: 'claude',
  readyTimeoutMs: 30_000,
  exitSequence: [{ text: '/exit' }, { key: 'Enter' }],
  // Checked 2026-11-29 in the installed Claude Code 2.1.331: a built-in local command
  // `compact`, "Free up context by summarizing the conversation so far"; the session continues.
  compactCommand: '/compact',
  permissionModes: ['manual', 'acceptEdits', 'auto', 'plan', 'dontAsk', 'bypassPermissions'],
  blockingPromptPatterns: CLAUDE_BLOCKING_PROMPTS,
}
