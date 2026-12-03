/**
 * OpenAI Codex CLI adapter.
 *
 * Checked against codex-cli 0.156.1 (`codex --help`, 2026-11-24):
 *   -m, --model <MODEL>
 *   -a, --ask-for-approval <on-request|never>
 *   -s, --sandbox <read-only|workspace-write|danger-full-access>
 *   --dangerously-bypass-approvals-and-sandbox
 * Graceful exit: type `/quit`, then Enter (verified live).
 *
 * SpinFlip permission modes → Codex flags:
 *   read-only        -a on-request -s read-only           (asks before any write)
 *   workspace-write  -a on-request -s workspace-write     (Codex's usual default)
 *   full-access      -a on-request -s danger-full-access
 *   never-ask        -a never      -s workspace-write     (failures go back to the model)
 *   bypass           --dangerously-bypass-approvals-and-sandbox
 * No permissionMode set: no flags, so Codex uses its own config.
 *
 * Shared daemon (codex-cli 0.172, 2026-11-24): Codex starts a background
 * "app-server" daemon on first use, shared by every later `codex` process of
 * the same user, and runs their shell commands with the environment the
 * daemon started with. Every Codex agent would then run `spinflip` with the
 * first agent's token: revoked (401) after that agent hibernates, or worse,
 * still valid, so another agent sends as it. `--no-daemon` makes each Codex run
 * its own server with its own environment (verified: its shell snapshot holds
 * the session's own SPINFLIP_* values). Older Codex has no such flag (and no
 * daemon), so the launch asks `codex --help` in the agent's own shell and adds
 * the flag only if it is listed.
 *
 * Status line (codex-cli 0.172, experimental feature `tui_extensions_statusline`):
 * SpinFlip registers bin/spinflip-statusline.mjs as an MCP status-line provider
 * for this session only, with -c overrides (the user's ~/.codex/config.toml is
 * untouched), and forwards the SPINFLIP_* variables to it (Codex gives MCP
 * servers a minimal environment). The provider id is the table
 * {server, tool}: the string forms are rejected as invalid. Unknown keys are
 * ignored by Codex versions without the feature.
 *
 * Codex shows a first-run "Trust this folder?" prompt and, sometimes, an
 * "Update available" prompt before the composer. Neither is answered
 * automatically; wake times out to `needs-attention`.
 */
import type { Agent } from '@shared/types'
import { splitArgs } from '@lib/shell'
import type { ProviderAdapter } from './types'
import { statusLineScript } from './statusline'

const MODE_FLAGS: Record<string, string[]> = {
  'read-only': ['-a', 'on-request', '-s', 'read-only'],
  'workspace-write': ['-a', 'on-request', '-s', 'workspace-write'],
  'full-access': ['-a', 'on-request', '-s', 'danger-full-access'],
  'never-ask': ['-a', 'never', '-s', 'workspace-write'],
  bypass: ['--dangerously-bypass-approvals-and-sandbox'],
}

/**
 * From tests/fixtures/codex-prompts/. Codex's selection prompts end with an
 * "enter … · esc …" footer as the last line of the pane; when no prompt is open
 * the last line is the model/directory footer under the composer. Options use
 * single-key shortcuts (`y`, `p`), which is why typing into an open prompt is unsafe.
 */
export const CODEX_BLOCKING_PROMPTS: RegExp[] = [
  // Command approval.
  /\n[ \t]*(?:› )?1\. Yes, proceed\b[\s\S]*\n[ \t]*Press enter to confirm or esc to cancel$/,
  // First-run folder trust.
  /\n[ \t]*(?:› )?1\. Trust and continue\n[\s\S]*\n[ \t]*enter continue · esc quit$/,
  // Update offer.
  /\n[ \t]*(?:› )?1\. Update now\b[\s\S]*\n[ \t]*enter continue · esc skip$/,
  // Any other Codex selection list: a numbered option list ending in an enter/esc footer.
  /\n[ \t]*(?:› )?1\. [^\n]+\n[\s\S]*\n[ \t]*(?:Press )?enter (?:to )?(?:confirm|continue|select)\b[^\n]*\besc\b[^\n]*$/i,
]

/** -c overrides that register and select SpinFlip's status-line provider (see above). */
export function codexStatusLineArgs(): string[] {
  const toml = (s: string) => JSON.stringify(s) // a TOML basic string for any path
  return [
    '-c',
    'features.tui_extensions_statusline=true',
    '-c',
    `mcp_servers.spinflip_status.command=${toml('node')}`,
    '-c',
    `mcp_servers.spinflip_status.args=[${toml(statusLineScript())},${toml('--codex')}]`,
    '-c',
    'mcp_servers.spinflip_status.env_vars=["SPINFLIP_TOKEN","SPINFLIP_URL","SPINFLIP_AGENT"]',
    '-c',
    'tui.status_line_provider={server="spinflip_status",tool="statusline"}',
  ]
}

/** Adds --no-daemon when the codex on the agent's PATH supports it (see above). */
export const CODEX_LAUNCHER = 'if codex --help 2>/dev/null | grep -q -e --no-daemon; then exec codex --no-daemon "$@"; fi; exec codex "$@"'

export const codexProvider: ProviderAdapter = {
  id: 'codex',
  binary: 'codex',
  buildCommand(agent: Agent): string[] {
    const argv = ['sh', '-c', CODEX_LAUNCHER, 'codex', ...codexStatusLineArgs()]
    if (agent.model) argv.push('--model', agent.model)
    if (agent.permissionMode) argv.push(...(MODE_FLAGS[agent.permissionMode] ?? []))
    argv.push(...splitArgs(agent.cliArgs))
    return argv
  },
  programKind: 'codex',
  readyTimeoutMs: 30_000,
  exitSequence: [{ text: '/quit' }, { waitMs: 300 }, { key: 'Enter' }],
  // Checked 2026-11-29 in the installed codex-cli 0.172.0: the slash command /compact,
  // "summarize conversation to prevent hitting the context limit"; the session continues.
  compactCommand: '/compact',
  permissionModes: Object.keys(MODE_FLAGS),
  blockingPromptPatterns: CODEX_BLOCKING_PROMPTS,
}
