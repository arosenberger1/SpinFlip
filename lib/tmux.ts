/**
 * The ONLY place SpinFlip runs tmux.
 *
 * - Always `tmux -L <socket>`: SpinFlip has its own tmux server, separate from
 *   the user's own sessions (socket from SPINFLIP_TMUX_SOCKET, default "spinflip").
 * - Always argv arrays through execFile: never a shell string, so session names,
 *   paths and typed text can't be interpreted by a shell.
 * - Always a cleaned environment: TMUX (a stale parent socket), Claude Code's
 *   nested-session markers and every SPINFLIP_* variable are removed, so nothing
 *   leaks from the server's own environment into agent sessions. Values an agent
 *   must have are passed explicitly (`new-session -e`).
 */
import { execFile, execFileSync } from 'child_process'
import { tmuxSocketName } from '@lib/config'

const DEFAULT_TIMEOUT_MS = 5000
const SCRUBBED_VARS = ['TMUX', 'TMUX_PANE', 'CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION']

export class TmuxError extends Error {
  constructor(
    message: string,
    public readonly args: string[],
    public readonly stderr: string,
    public readonly exitCode: number | null,
  ) {
    super(message)
  }
}

export interface TmuxOptions {
  timeoutMs?: number
}

/** The environment tmux (and so every new tmux server and session) starts with. */
export function tmuxEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (SCRUBBED_VARS.includes(k) || k.startsWith('SPINFLIP_')) continue
    env[k] = v
  }
  return env
}

function fullArgs(args: string[]): string[] {
  return ['-L', tmuxSocketName(), ...args]
}

/** Run tmux and resolve with stdout; reject with TmuxError on failure. */
export function tmux(args: string[], opts: TmuxOptions = {}): Promise<string> {
  const argv = fullArgs(args)
  return new Promise((resolve, reject) => {
    execFile(
      'tmux',
      argv,
      { env: tmuxEnv(), timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const code = typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : null
          reject(new TmuxError(`tmux ${args[0] ?? ''} failed: ${String(stderr).trim() || err.message}`, args, String(stderr), code))
          return
        }
        resolve(String(stdout))
      },
    )
  })
}

/** Synchronous variant, for the few callers that can't await. */
export function tmuxSync(args: string[], opts: TmuxOptions = {}): string {
  try {
    return execFileSync('tmux', fullArgs(args), {
      env: tmuxEnv(),
      timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (err) {
    const e = err as { stderr?: Buffer | string; status?: number | null; message: string }
    const stderr = e.stderr ? String(e.stderr) : ''
    throw new TmuxError(`tmux ${args[0] ?? ''} failed: ${stderr.trim() || e.message}`, args, stderr, e.status ?? null)
  }
}

/** argv for the PTY bridge: `tmux -L <socket> attach-session -t <name>`. */
export function tmuxAttachArgs(name: string): string[] {
  return fullArgs(['attach-session', '-t', name])
}
