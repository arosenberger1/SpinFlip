/**
 * SpinFlip's status line for agent CLIs (bin/spinflip-statusline.mjs). Each
 * provider wires it in its own way, for its own sessions only; the user's
 * global CLI settings are never changed:
 *
 *   Claude  `--settings` with a statusLine command (Claude pipes JSON to it)
 *   Cursor  a per-agent CURSOR_CONFIG_DIR whose cli-config.json has a statusLine
 *           command (same JSON shape as Claude)
 *   Codex   an MCP status-line provider (experimental Codex feature
 *           `tui_extensions_statusline`), selected with -c overrides
 *
 * The script reports to POST /api/status with the session's own token.
 */
import path from 'path'
import { getConfig } from '@lib/config'
import { quoteArg } from '@lib/shell'

export function statusLineScript(): string {
  return path.join(getConfig().repoRoot, 'bin', 'spinflip-statusline.mjs')
}

/** Shell command line for a statusLine "command" setting (Claude, Cursor). */
export function statusLineCommand(): string {
  return `node ${quoteArg(statusLineScript())}`
}
