/**
 * Cursor CLI adapter. The binary is `cursor-agent`; `cursor` opens
 * the editor instead.
 *
 * Checked against cursor-agent 2026.09.18-9a7762b (`cursor-agent --help`, 2026-11-24):
 *   --model <model>
 *   --mode <plan|ask>     read-only planning / Q&A modes
 *   --auto-review         a server classifier runs safe tool calls, prompts for the rest
 *   -f, --force (--yolo)  run everything unless explicitly denied
 *   --trust               trust the workspace without prompting (not used: the operator decides)
 *
 * SpinFlip permission modes → Cursor flags:
 *   plan         --mode plan
 *   ask          --mode ask
 *   auto-review  --auto-review
 *   force        --force
 * No permissionMode set: no flags (Cursor prompts before tool calls).
 *
 * Status line (verified with cursor-agent 2026.11.22, logged in, 2026-11-25):
 * Cursor reads its statusLine setting only from cli-config.json in its config
 * folder (CURSOR_CONFIG_DIR, default ~/.cursor). At wake, prepareLaunch builds
 * a per-agent folder, $SPINFLIP_HOME/cursor/<agent>/, in which every entry of the
 * user's folder is a symlink (projects/workspace trust, chats, skills, … stay
 * shared) except cli-config.json: that is a fresh copy of the user's file with
 * SpinFlip's statusLine command added. The login (~/.config/cursor/auth.json)
 * is elsewhere and unaffected. The copy is rebuilt at every wake, so other
 * changes the agent's CLI makes to it last only until then, except its
 * permission lists: entries added in the session ("Add Shell(x) to allowlist")
 * are merged into the new copy, so an approval given once stays given.
 *
 * Verified logged in with cursor-agent 2026.11.22 (captures in
 * tests/fixtures/cursor-prompts/): the composer is a `▄▄▄`/`▀▀▀` box
 * whose input line starts with `→` (programKind 'cursor' in lib/tmux-submit.ts);
 * while a turn runs that line ends with `ctrl+c to stop`; a typed line plus Enter
 * submits; Ctrl-C twice exits with status 0 ("Press Ctrl+C again to exit").
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { Agent } from '@shared/types'
import { getConfig } from '@lib/config'
import { splitArgs } from '@lib/shell'
import type { ProviderAdapter } from './types'
import { statusLineCommand } from './statusline'

/** The user's own Cursor config folder. */
export function userCursorConfigDir(): string {
  return process.env.CURSOR_CONFIG_DIR || path.join(os.homedir(), '.cursor')
}

/** This agent's Cursor config folder (see the status line note above). */
export function agentCursorConfigDir(agent: Agent): string {
  return path.join(getConfig().home, 'cursor', agent.name)
}

const CONFIG_FILE = 'cli-config.json'

function readJsonObject(file: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch {
    // missing or unreadable
  }
  return {}
}

/** The user's permissions plus anything the agent's own previous copy added (allow and deny, deduplicated). */
function mergePermissions(user: unknown, agent: unknown): unknown {
  const u = (user && typeof user === 'object' ? user : {}) as Record<string, unknown>
  const a = (agent && typeof agent === 'object' ? agent : {}) as Record<string, unknown>
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  if (!list(a.allow).length && !list(a.deny).length) return user
  return { ...u, allow: [...new Set([...list(u.allow), ...list(a.allow)])], deny: [...new Set([...list(u.deny), ...list(a.deny)])] }
}

/** Build or refresh the agent's config folder: symlinks to the user's entries, plus our cli-config.json. */
export function prepareCursorConfigDir(agent: Agent, userDir = userCursorConfigDir()): string {
  const dir = agentCursorConfigDir(agent)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  let entries: string[] = []
  try {
    entries = fs.readdirSync(userDir)
  } catch {
    // The user has never run Cursor: the agent's folder starts empty.
  }
  for (const entry of entries) {
    if (entry === CONFIG_FILE) continue
    const link = path.join(dir, entry)
    let existing: fs.Stats | null = null
    try {
      existing = fs.lstatSync(link)
    } catch {
      // missing
    }
    // Never replace a real file or folder Cursor created here; only add missing links.
    if (!existing) fs.symlinkSync(path.join(userDir, entry), link)
  }
  const config = readJsonObject(path.join(userDir, CONFIG_FILE)) // missing: Cursor fills in its defaults
  const file = path.join(dir, CONFIG_FILE)
  config.permissions = mergePermissions(config.permissions, readJsonObject(file).permissions)
  config.statusLine = { type: 'command', command: statusLineCommand(), updateIntervalMs: 1000 }
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(tmp, file)
  return dir
}

const MODE_FLAGS: Record<string, string[]> = {
  plan: ['--mode', 'plan'],
  ask: ['--mode', 'ask'],
  'auto-review': ['--auto-review'],
  force: ['--force'],
}

/**
 * From tests/fixtures/cursor-prompts/. Each is anchored to the prompt's own last
 * line, which is the last line of the pane while it is open (Cursor hides the
 * composer and the status line under a tool-approval list).
 */
export const CURSOR_BLOCKING_PROMPTS: RegExp[] = [
  // Not logged in: any key starts a browser login.
  /(?:^|\n)[ \t]*Press any key to log in\.\.\.$/,
  // Tool approval ("Run this command?" and the like): a `→` option list ending in this line.
  /\n[ \t]*(?:→ )?Skip & tell the agent what to do instead \(esc or n\)$/,
  // After skipping an approval, the composer asks what to do instead; typing a notice would answer it.
  /\n[ \t]*→ Tell the agent what to do instead \(Enter to send, empty to skip, Esc to cancel\)[^\n]*\n[ \t]*▀{3,}$/,
  // First run in an untrusted folder.
  /\[a\] Trust this workspace[\s\S]*Use arrow keys to navigate, Enter to select, or press the key shown[\s\S]*\n[ \t]*╰─+[^\n]*$/,
]

export const cursorProvider: ProviderAdapter = {
  id: 'cursor',
  binary: 'cursor-agent',
  prepareLaunch(agent: Agent): void {
    prepareCursorConfigDir(agent)
  },
  buildCommand(agent: Agent): string[] {
    const argv = ['env', `CURSOR_CONFIG_DIR=${agentCursorConfigDir(agent)}`, 'cursor-agent']
    if (agent.model) argv.push('--model', agent.model)
    if (agent.permissionMode) argv.push(...(MODE_FLAGS[agent.permissionMode] ?? []))
    argv.push(...splitArgs(agent.cliArgs))
    return argv
  },
  programKind: 'cursor',
  readyTimeoutMs: 30_000,
  exitSequence: [{ key: 'C-c' }, { waitMs: 500 }, { key: 'C-c' }],
  // Checked 2026-11-29 in the installed cursor-agent 2026.11.22: the slash command
  // /summarize, "Summarize the conversation to reduce context" (/compress and /compact
  // only match it in the picker); the session continues.
  compactCommand: '/summarize',
  permissionModes: Object.keys(MODE_FLAGS),
  blockingPromptPatterns: CURSOR_BLOCKING_PROMPTS,
}
