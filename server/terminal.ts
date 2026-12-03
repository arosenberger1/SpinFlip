/**
 * Terminal bridge: `/term?agent=<name>` WebSocket ⇄ node-pty running
 * `tmux attach-session -t <name>`. Ported from the original server.mjs, keeping
 * only the terminal path.
 *
 * - PTYs are pooled: every browser client of one agent shares one PTY.
 * - The PTY is created on the first client and destroyed PTY_CLEANUP_GRACE_MS
 *   after the last client leaves (so a quick reconnect reuses it).
 * - On connect the client gets the pane's scrollback (capture-pane), then joins
 *   the live broadcast 150 ms later so the PTY's initial attach redraw isn't
 *   duplicated on screen.
 * - Operator only: the upgrade needs our own Host, our own browser
 *   Origin and the operator cookie. Agents may never use the terminal socket.
 */
import type { IncomingMessage } from 'http'
import type { Duplex } from 'stream'
import { spawn as spawnPtyProcess, type IPty } from 'node-pty'
import { WebSocketServer, type WebSocket } from 'ws'
import { getRuntime, sessionExistsSync } from '@lib/agent-runtime'
import { isAgentNameSyntax } from '@lib/names'
import { tmuxEnv, tmuxSync } from '@lib/tmux'
import { sessionActivity } from '@lib/state'
import { isAllowedHost, isAllowedOrigin, type Authenticator } from '@lib/auth'

const PTY_CLEANUP_GRACE_MS = 30 * 1000
const ORPHAN_CLEANUP_INTERVAL_MS = 5 * 60 * 1000
const PTY_SPAWN_MAX_RETRIES = 3
const PTY_SPAWN_RETRY_DELAY_MS = 500
const HISTORY_JOIN_DELAY_MS = 150

interface TerminalSession {
  clients: Set<WebSocket>
  ptyProcess: IPty
  cleanupTimer: ReturnType<typeof setTimeout> | null
  cleanedUp: boolean
  /** The tmux client has started leaving (detach or session end); later output is dropped. */
  ended: boolean
}

const terminalSessions = new Map<string, TerminalSession>()

/** Kill a PTY: SIGTERM via node-pty, then SIGKILL after 3 s if it's still alive. */
function killPtyProcess(ptyProcess: IPty, name: string, alreadyExited: boolean): void {
  if (alreadyExited) return
  const pid = ptyProcess.pid
  try {
    ptyProcess.kill()
  } catch {
    // Already dead.
  }
  setTimeout(() => {
    try {
      process.kill(pid, 0) // throws if the process is gone
      try {
        ptyProcess.kill('SIGKILL')
      } catch {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          /* gone */
        }
      }
      console.log(`[term] Force-killed PTY for ${name} (pid ${pid})`)
    } catch {
      // Exited after SIGTERM.
    }
  }, 3000).unref()
}

function cleanupSession(name: string, state: TerminalSession, reason: string, ptyExited = false): void {
  if (state.cleanedUp) return
  state.cleanedUp = true
  if (state.cleanupTimer) {
    clearTimeout(state.cleanupTimer)
    state.cleanupTimer = null
  }
  killPtyProcess(state.ptyProcess, name, ptyExited)
  for (const client of state.clients) {
    try {
      if (client.readyState === client.OPEN) client.close(1000, 'Session closed')
    } catch {
      // ignore
    }
  }
  state.clients.clear()
  terminalSessions.delete(name)
  sessionActivity.delete(name)
  console.log(`[term] Session ${name} cleaned up (${reason}). Active PTYs: ${terminalSessions.size}`)
}

function handleClientDisconnect(ws: WebSocket, name: string, state: TerminalSession): void {
  state.clients.delete(ws)
  if (state.clients.size > 0 || state.cleanedUp) return
  if (state.cleanupTimer) clearTimeout(state.cleanupTimer)
  state.cleanupTimer = setTimeout(() => {
    if (state.clients.size === 0) cleanupSession(name, state, 'no clients after grace period')
  }, PTY_CLEANUP_GRACE_MS)
}

/** Output with printable content counts as activity; cursor blinks and bare escapes don't. */
function isSubstantialOutput(data: string): boolean {
  return data.length >= 3 && !(data.startsWith('\x1b') && !/[\x20-\x7E]/.test(data))
}

async function spawnPty(name: string, cols: number, rows: number): Promise<IPty> {
  const { command, args } = getRuntime().getAttachCommand(name)
  let lastError: unknown
  for (let attempt = 1; attempt <= PTY_SPAWN_MAX_RETRIES; attempt++) {
    try {
      return spawnPtyProcess(command, args, {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: process.env.HOME || process.cwd(),
        env: tmuxEnv() as Record<string, string>,
      })
    } catch (err) {
      // tmux may still be detaching a PTY that was just cleaned up; retry shortly.
      lastError = err
      if (attempt < PTY_SPAWN_MAX_RETRIES) await new Promise((r) => setTimeout(r, PTY_SPAWN_RETRY_DELAY_MS))
    }
  }
  throw lastError
}

const LEAVE_ALT_SCREEN = '\x1b[?1049l'
// One escape sequence: CSI (ESC [ … final), charset (ESC ( B), or ESC = / ESC >.
const TRAILING_ESCAPES = /(?:\x1b\[[0-?]*[ -/]*[@-~]|\x1b[()][ -~]|\x1b[=>78])*$/

/**
 * The attached tmux client leaves the alternate screen (ESC[?1049l) only when it
 * detaches or its session ends. Just before that it resets the scroll region,
 * CLEARS the screen and resets modes; after it, it prints "[exited]". Cut the
 * whole teardown, i.e. the run of escape sequences ending in ESC[?1049l and
 * everything after it, so browsers keep showing the session's last screen.
 * Returns the input unchanged when there is no teardown in it.
 */
export function stripTmuxTeardown(data: string): string {
  const end = data.indexOf(LEAVE_ALT_SCREEN)
  if (end === -1) return data
  const before = data.slice(0, end)
  return before.slice(0, before.length - (before.match(TRAILING_ESCAPES)?.[0].length ?? 0))
}

/** Close code for "this agent has no tmux session": the client stops retrying. */
export const CLOSE_NO_SESSION = 4004

function sendError(ws: WebSocket, message: string, closeReason: string, code = 1011): void {
  try {
    ws.send(JSON.stringify({ type: 'error', message }))
  } catch {
    // ignore
  }
  ws.close(code, closeReason.slice(0, 120))
}

async function handleConnection(ws: WebSocket, url: URL): Promise<void> {
  const name = url.searchParams.get('agent') ?? ''
  if (!isAgentNameSyntax(name)) {
    ws.close(1008, 'Invalid or missing agent name')
    return
  }

  let state = terminalSessions.get(name)
  if (!state) {
    if (!sessionExistsSync(name)) {
      sendError(ws, `No running session for agent "${name}".`, 'tmux session not found', CLOSE_NO_SESSION)
      return
    }
    const cols = parseInt(url.searchParams.get('cols') ?? '', 10) || 80
    const rows = parseInt(url.searchParams.get('rows') ?? '', 10) || 24
    let ptyProcess: IPty
    try {
      ptyProcess = await spawnPty(name, cols, rows)
    } catch (err) {
      sendError(ws, `Failed to attach to agent "${name}".`, `PTY spawn failed: ${(err as Error).message}`)
      return
    }
    // Another client may have created the session while we were spawning.
    const existing = terminalSessions.get(name)
    if (existing) {
      killPtyProcess(ptyProcess, name, false)
      state = existing
    } else {
      const created: TerminalSession = { clients: new Set(), ptyProcess, cleanupTimer: null, cleanedUp: false, ended: false }
      terminalSessions.set(name, created)
      ptyProcess.onData((raw) => {
        // Browsers keep the session's last screen after it ends (see stripTmuxTeardown).
        if (created.ended) return
        const data = stripTmuxTeardown(raw)
        if (data !== raw) created.ended = true
        if (!data) return
        if (isSubstantialOutput(data)) sessionActivity.set(name, Date.now())
        for (const client of created.clients) {
          if (client.readyState === client.OPEN) {
            try {
              client.send(data)
            } catch {
              /* ignore */
            }
          }
        }
      })
      ptyProcess.onExit(({ exitCode, signal }) => {
        cleanupSession(name, created, `pty exited (${exitCode ?? signal})`, true)
      })
      state = created
    }
  }
  const session = state

  // Let xterm.js handle the mouse: a user's `set -g mouse on` would otherwise make
  // tmux capture drags and wheel events into copy mode.
  try {
    tmuxSync(['set-option', '-t', `=${name}`, 'mouse', 'off'], { timeoutMs: 2000 })
  } catch {
    // Not fatal.
  }

  // Send scrollback + visible pane with colors, before joining the live broadcast.
  try {
    const pane = tmuxSync(['capture-pane', '-t', `=${name}:`, '-e', '-p', '-S', '-5000'], { timeoutMs: 3000 })
    if (pane.trim() && ws.readyState === ws.OPEN) ws.send(pane.replace(/\n/g, '\r\n'))
  } catch {
    // The client still gets live output once it joins.
  }

  sessionActivity.set(name, Date.now())
  if (session.cleanupTimer) {
    clearTimeout(session.cleanupTimer)
    session.cleanupTimer = null
  }

  setTimeout(() => {
    if (session.cleanedUp || ws.readyState !== ws.OPEN) return
    session.clients.add(ws)
    ws.send(JSON.stringify({ type: 'history-complete' }))
  }, HISTORY_JOIN_DELAY_MS)

  ws.on('message', (raw) => {
    const message = raw.toString()
    if (message.startsWith('{')) {
      try {
        const parsed = JSON.parse(message)
        if (parsed?.type === 'ping') {
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'pong' }))
          return
        }
        if (parsed?.type === 'resize') {
          const cols = Number(parsed.cols)
          const rows = Number(parsed.rows)
          if (Number.isInteger(cols) && Number.isInteger(rows) && cols > 0 && rows > 0 && cols <= 1000 && rows <= 1000) {
            try {
              session.ptyProcess.resize(cols, rows)
            } catch {
              /* PTY gone */
            }
          }
          return
        }
        if (parsed && typeof parsed.type === 'string') return // other protocol messages: ignore
      } catch {
        // Not JSON: keyboard input that happens to start with "{".
      }
    }
    if (!session.cleanedUp) session.ptyProcess.write(message)
  })
  ws.on('close', () => handleClientDisconnect(ws, name, session))
  ws.on('error', () => handleClientDisconnect(ws, name, session))
}

export interface TerminalServer {
  /** Handle an HTTP upgrade for `/term`. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void
  /** Kill every PTY (tmux sessions keep running) and stop timers. */
  close(): void
}

export interface TerminalServerOptions {
  auth: Authenticator
  /** The port the HTTP server is bound to (for the Host and Origin checks). */
  port: () => number
}

const STATUS_TEXT: Record<number, string> = { 401: 'Unauthorized', 403: 'Forbidden' }

/** Refuse an upgrade with a plain HTTP response and drop the socket. */
function rejectUpgrade(socket: Duplex, status: 401 | 403, reason: string): void {
  try {
    socket.write(
      `HTTP/1.1 ${status} ${STATUS_TEXT[status]}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(reason)}\r\n\r\n${reason}`,
    )
  } finally {
    socket.destroy()
  }
}

/** Why an upgrade must be refused, or null if it may proceed. */
export function checkTerminalUpgrade(req: IncomingMessage, opts: TerminalServerOptions): { status: 401 | 403; reason: string } | null {
  const port = opts.port()
  if (!isAllowedHost(req.headers.host, port)) return { status: 403, reason: 'Unexpected Host header' }
  if (!isAllowedOrigin(req.headers.origin, port)) return { status: 403, reason: 'Origin not allowed' }
  const principal = opts.auth.authenticate(req)
  if (!principal) return { status: 401, reason: 'Operator login required' }
  if (principal.kind !== 'operator') return { status: 403, reason: 'Agents may not use the terminal' }
  return null
}

export function createTerminalServer(opts: TerminalServerOptions): TerminalServer {
  const wss = new WebSocketServer({ noServer: true })

  const orphanTimer = setInterval(() => {
    for (const [name, state] of terminalSessions) {
      if (!state.cleanedUp && state.clients.size === 0 && !state.cleanupTimer) {
        cleanupSession(name, state, 'orphan cleanup')
      }
    }
  }, ORPHAN_CLEANUP_INTERVAL_MS)
  orphanTimer.unref()

  return {
    handleUpgrade(req, socket, head) {
      const refusal = checkTerminalUpgrade(req, opts)
      if (refusal) {
        rejectUpgrade(socket, refusal.status, refusal.reason)
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      wss.handleUpgrade(req, socket, head, (ws) => {
        handleConnection(ws, url).catch((err) => {
          console.error('[term] Connection handler failed:', err)
          try {
            ws.close(1011, 'Internal error')
          } catch {
            /* ignore */
          }
        })
      })
    },
    close() {
      clearInterval(orphanTimer)
      for (const [name, state] of terminalSessions) cleanupSession(name, state, 'server shutdown')
      for (const client of wss.clients) client.terminate()
      wss.close()
    },
  }
}
