/**
 * Agent runtime: the tmux operations SpinFlip needs, behind one interface so
 * tests can swap in a fake (`setRuntime`). Every call goes through `lib/tmux.ts`
 * (dedicated socket, argv only, cleaned environment).
 */
import { tmux, tmuxSync, tmuxAttachArgs } from '@lib/tmux'
import { type Transport } from '@lib/tmux-submit'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export interface AgentRuntime {
  /** Names of all sessions on SpinFlip's tmux socket ([] when no tmux server is running). */
  listSessionNames(): Promise<string[]>
  sessionExists(name: string): Promise<boolean>
  /** The command running in the session's active pane, e.g. "bash" or "node". */
  paneCurrentCommand(name: string): Promise<string | null>

  /** Create a detached session in `cwd` with `env` set for the new process. */
  createSession(name: string, cwd: string, env: Record<string, string>): Promise<void>
  killSession(name: string): Promise<void>

  /** Type `text` literally (never interpreted as key names); optionally press Enter after. */
  sendText(name: string, text: string, opts?: { enter?: boolean }): Promise<void>
  /** Press named keys, e.g. "Enter", "C-u", "Escape". */
  sendKeys(name: string, ...keys: string[]): Promise<void>
  /** Visible pane plus optional scrollback rows (plain text). '' if it can't be captured. */
  capturePane(name: string, historyLines?: number): Promise<string>

  /** Remove a variable from the session's stored environment (`set-environment -u`). */
  unsetEnvironment(name: string, key: string): Promise<void>

  /** Spawn args for node-pty; the runtime doesn't own the PTY. */
  getAttachCommand(name: string): { command: string; args: string[] }
}

export class TmuxRuntime implements AgentRuntime {
  async listSessionNames(): Promise<string[]> {
    try {
      const out = await tmux(['list-sessions', '-F', '#{session_name}'])
      return out
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
    } catch {
      return [] // no tmux server running on our socket
    }
  }

  async sessionExists(name: string): Promise<boolean> {
    try {
      await tmux(['has-session', '-t', `=${name}`])
      return true
    } catch {
      return false
    }
  }

  async paneCurrentCommand(name: string): Promise<string | null> {
    try {
      return (await tmux(['display-message', '-p', '-t', `=${name}:`, '#{pane_current_command}'])).trim() || null
    } catch {
      return null
    }
  }

  async createSession(name: string, cwd: string, env: Record<string, string>): Promise<void> {
    const envArgs = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`])
    await tmux(['new-session', '-d', '-s', name, '-c', cwd, '-x', '200', '-y', '50', ...envArgs])
  }

  async killSession(name: string): Promise<void> {
    await tmux(['kill-session', '-t', `=${name}`])
  }

  async sendText(name: string, text: string, opts: { enter?: boolean } = {}): Promise<void> {
    if (text.length > 0) await tmux(['send-keys', '-t', `=${name}:`, '-l', '--', text])
    if (opts.enter) {
      // Give the TUI (Claude Code, Codex, …) a moment to take in the text first;
      // an Enter in the same tick can be processed before the input updates.
      await sleep(100)
      await tmux(['send-keys', '-t', `=${name}:`, 'Enter'])
    }
  }

  async sendKeys(name: string, ...keys: string[]): Promise<void> {
    if (keys.length === 0) return
    await tmux(['send-keys', '-t', `=${name}:`, ...keys])
  }

  async capturePane(name: string, historyLines = 0): Promise<string> {
    try {
      // tmux defaults to the visible pane. Negative -S includes that many history rows.
      const history = Math.floor(historyLines)
      const start = history > 0 ? ['-S', `-${history}`] : []
      return await tmux(['capture-pane', '-p', '-t', `=${name}:`, ...start], { timeoutMs: 3000 })
    } catch {
      return ''
    }
  }

  async unsetEnvironment(name: string, key: string): Promise<void> {
    await tmux(['set-environment', '-u', '-t', `=${name}`, key])
  }

  getAttachCommand(name: string): { command: string; args: string[] } {
    return { command: 'tmux', args: tmuxAttachArgs(`=${name}`) }
  }
}

/**
 * A tmux-submit `Transport` over one agent's pane, so `submitWithConfirm` can
 * type, press keys and re-read the pane while confirming a submit.
 * `targetLabel` keys the per-pane write lock.
 */
export function makeHostTransport(sessionName: string): Transport {
  const runtime = getRuntime()
  return {
    targetLabel: `tmux/${sessionName}`,
    sendText: (keys) => runtime.sendText(sessionName, keys),
    sendKey: (key) => runtime.sendKeys(sessionName, key),
    capturePane: () => runtime.capturePane(sessionName),
  }
}

let defaultRuntime: AgentRuntime = new TmuxRuntime()

export function getRuntime(): AgentRuntime {
  return defaultRuntime
}

export function setRuntime(r: AgentRuntime): void {
  defaultRuntime = r
}

/** Synchronous existence check, for callers that can't await. */
export function sessionExistsSync(name: string): boolean {
  try {
    tmuxSync(['has-session', '-t', `=${name}`], { timeoutMs: 2000 })
    return true
  } catch {
    return false
  }
}
