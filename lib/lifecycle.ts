/**
 * Agent lifecycle: wake, hibernate, restart.
 *
 * Wake is the ONLY place a session token leaves the server: it goes into the
 * new tmux session's environment (`new-session -e`) and is then removed from
 * tmux's stored environment. Nothing typed into the pane ever contains it.
 *
 * Wake and hibernate for one agent run one after another (per-agent lock).
 */
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import type { Agent, AgentStatus } from '@shared/types'
import { getConfig } from '@lib/config'
import { getAgent } from '@lib/agents'
import { teamForAgent } from '@lib/teams'
import { getRuntime, makeHostTransport } from '@lib/agent-runtime'
import { getProvider, paneHasBlockingPrompt, type ProviderAdapter } from '@lib/providers'
import { quoteArg, shellQuote } from '@lib/shell'
import { currentSessionId, issueToken, revokeAgent } from '@lib/tokens'
import { agentLocks, sessionEnded, status, unsentStartPrompt } from '@lib/state'
import { clearFlag } from '@lib/attention'
import { briefLineFor, watchMemoryFetch } from '@lib/memory-wake'
import { clearLiveStatus } from '@lib/live-status'
import { audit, type AuditAction } from '@lib/audit'
import { probeTransportInputReady, submitWithConfirm } from '@lib/tmux-submit'
import { detectImmediateLaunchFailure, guardLaunchCommand, prepareLaunchExitStatusFile } from '@lib/launch-exit-guard'
import { invalidField, notFound, ok, operationFailed, serviceError, type ServiceResult } from '@lib/service-errors'

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** Cleared before every launch so a CLI started from inside Claude Code doesn't think it's nested. */
const LAUNCH_ENV_SCRUB = 'unset CLAUDECODE CLAUDE_CODE_CHILD_SESSION'

const SHELLS = new Set(['bash', 'zsh', 'sh', 'dash', 'fish', 'ksh'])
export const isShell = (cmd: string | null | undefined): boolean => !!cmd && SHELLS.has(cmd.replace(/^-/, ''))

/** submitWithConfirm's diagnostics (why a prompt didn't land or wasn't confirmed) go to the server log. */
export const logSubmit = (msg: string): void => console.warn(msg)

const READY_POLL_MS = 1000
const HIBERNATE_WAIT_MS = 10_000
const START_PROMPT_DEADLINE_MS = 20_000

export interface WakeOptions {
  /** Use this directory for this session only; it is not saved on the agent. */
  workingDirectory?: string
  /**
   * Type this instead of the agent's start prompt (a scheduled task).
   * Rendered with the same variables; the start prompt isn't typed at
   * all. Server-internal: the wake route never passes it through.
   */
  prompt?: string
}

/**
 * Who asked: a name for the audit log (an agent name or `human`), plus the
 * caller's session id when an agent asked. A plain string is a
 * caller without a session (the operator, tests).
 */
export type Actor = string | { name: string; sessionId?: string }

function actorParts(actor: Actor): { name: string; sessionId?: string } {
  return typeof actor === 'string' ? { name: actor } : actor
}

/** Lifecycle audit row: `session_id` is the CALLER's session; a woken agent's new session goes in detail. */
function auditLifecycle(action: AuditAction, actor: Actor, target: string, detail?: Record<string, unknown>): void {
  const { name, sessionId } = actorParts(actor)
  audit(action, name, { target, sessionId, detail })
}

export interface LifecycleResult {
  agent: string
  status: AgentStatus
  alreadyRunning?: boolean
  sessionId?: string
}

export function getStatus(agentId: string): AgentStatus {
  return status.get(agentId) ?? 'hibernated'
}

/** Run `fn` after any earlier lifecycle call for the same agent has finished. */
export function withAgentLock<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
  const prev = agentLocks.get(agentId) ?? Promise.resolve()
  const run = prev.then(fn, fn)
  const tail = run.catch(() => undefined)
  agentLocks.set(agentId, tail)
  void tail.then(() => {
    if (agentLocks.get(agentId) === tail) agentLocks.delete(agentId)
  })
  return run
}

function exitStatusFile(name: string): string {
  const dir = path.join(getConfig().home, 'run')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  return path.join(dir, `${name}.exit`)
}

/** `${agentName}`, `${workingDirectory}` and `${teams}` (the agent's one team, or empty) in a start prompt. */
export function renderStartPrompt(template: string, agent: Agent, cwd: string): string {
  const teams = teamForAgent(agent.id)?.name ?? ''
  return template
    .replace(/\$\{agentName\}/g, agent.name)
    .replace(/\$\{workingDirectory\}/g, cwd)
    .replace(/\$\{teams\}/g, teams)
}

function resolveAdapter(agent: Agent): ProviderAdapter | ServiceResult<never> {
  try {
    return getProvider(agent.provider)
  } catch {
    return invalidField('provider', `Provider ${agent.provider} is not available`)
  }
}

/**
 * Wait until the CLI's composer accepts input. Never types while a blocking
 * prompt (trust, update, permission) is open, so the probe can't answer it.
 * Returns 'ready', 'exited' (back at the shell) or 'timeout'.
 */
async function waitForReady(name: string, adapter: ProviderAdapter): Promise<'ready' | 'exited' | 'timeout'> {
  const runtime = getRuntime()
  const transport = makeHostTransport(name)
  const deadline = Date.now() + adapter.readyTimeoutMs
  while (Date.now() < deadline) {
    const cmd = await runtime.paneCurrentCommand(name)
    if (cmd === null) return 'exited' // the session is gone
    if (isShell(cmd)) return 'exited'
    const pane = await runtime.capturePane(name, 60)
    if (!paneHasBlockingPrompt(adapter, pane) && (await probeTransportInputReady(transport, adapter.programKind))) {
      return 'ready'
    }
    await sleep(Math.min(READY_POLL_MS, Math.max(0, deadline - Date.now())))
  }
  return 'timeout'
}

async function wakeUnlocked(agent: Agent, opts: WakeOptions, actor: Actor): Promise<ServiceResult<LifecycleResult>> {
  const runtime = getRuntime()
  const name = agent.name
  if (await runtime.sessionExists(name)) {
    return ok({ agent: name, status: getStatus(agent.id), alreadyRunning: true })
  }
  clearFlag(agent.id)
  unsentStartPrompt.delete(agent.id)

  let cwd = agent.workingDirectory
  if (opts.workingDirectory !== undefined) {
    const wd = opts.workingDirectory
    let isDir = false
    try {
      isDir = typeof wd === 'string' && path.isAbsolute(wd) && fs.statSync(wd).isDirectory()
    } catch {
      // missing
    }
    if (!isDir) return invalidField('workingDirectory', `${String(wd)} is not an existing absolute directory`)
    cwd = wd
  } else if (!fs.existsSync(cwd)) {
    return invalidField('workingDirectory', `${cwd} does not exist; fix the agent or pass a workingDirectory`)
  }

  const adapter = resolveAdapter(agent)
  if (!('buildCommand' in adapter)) return adapter

  const sessionId = crypto.randomUUID()
  status.set(agent.id, 'waking')
  clearLiveStatus(agent.id) // a new session reports its own status
  const token = issueToken(agent.id, sessionId)
  try {
    // The token reaches the agent only through the session's environment.
    await runtime.createSession(name, cwd, {
      SPINFLIP_TOKEN: token,
      SPINFLIP_AGENT: name,
      SPINFLIP_SESSION_ID: sessionId,
      SPINFLIP_URL: getConfig().baseUrl,
    })
    // It is removed from tmux's stored environment straight away.
    await runtime.unsetEnvironment(name, 'SPINFLIP_TOKEN')
  } catch (err) {
    revokeAgent(agent.id)
    status.set(agent.id, 'hibernated')
    await runtime.killSession(name).catch(() => {})
    return operationFailed('create the tmux session', (err as Error).message)
  }

  const exitFile = exitStatusFile(name)
  prepareLaunchExitStatusFile(exitFile)
  // Put bin/ first on PATH so the agent can run `spinflip` without a global install.
  // Done in the launch line (after the shell's startup files, which may rebuild PATH).
  const binPath = `export PATH=${quoteArg(path.join(getConfig().repoRoot, 'bin'))}:"$PATH"`
  try {
    adapter.prepareLaunch?.(agent)
  } catch (err) {
    // Only the status line depends on it; start the CLI anyway.
    console.warn(`[wake] ${name}: preparing the ${adapter.binary} launch failed: ${(err as Error).message}`)
  }
  const launch = guardLaunchCommand(`${LAUNCH_ENV_SCRUB}; ${binPath}; ${shellQuote(adapter.buildCommand(agent))}`, exitFile)
  await runtime.sendText(name, launch, { enter: true })

  const exitCode = await detectImmediateLaunchFailure(exitFile)
  const ready = exitCode !== null ? 'exited' : await waitForReady(name, adapter)
  if (ready === 'exited') {
    revokeAgent(agent.id)
    status.set(agent.id, 'exited')
    auditLifecycle('wake', actor, name, { cwd, sessionId, result: 'exited', exitCode, ...(opts.prompt !== undefined ? { promptOverride: true } : {}) })
    return operationFailed(`start ${adapter.binary}`, exitCode !== null ? `it exited with status ${exitCode}` : 'it exited straight away')
  }
  if (ready === 'timeout') {
    // Keep the session and token: the operator should look at the terminal (trust prompt, login, …).
    console.warn(`[wake] ${name}: ${adapter.binary} was not ready for input within ${adapter.readyTimeoutMs / 1000} s; it needs attention`)
    status.set(agent.id, 'needs-attention')
    auditLifecycle('wake', actor, name, { cwd, sessionId, result: 'needs-attention', ...(opts.prompt !== undefined ? { promptOverride: true } : {}) })
    return ok({ agent: name, status: 'needs-attention', sessionId })
  }

  // A prompt override replaces the start prompt; the audit row says so, never what it was.
  const override = opts.prompt !== undefined
  const template = override ? opts.prompt : agent.startPrompt
  const promptNote = override ? { promptOverride: true } : {}
  // With memory on and a checkpoint, the prompt starts with "run spinflip brief".
  // Joined with a space, not a newline: a CLI that submits at every newline would split it.
  const briefLine = briefLineFor(agent)
  const rendered = template ? renderStartPrompt(template, agent, cwd) : ''
  if (briefLine || rendered) {
    const prompt = [briefLine, rendered].filter(Boolean).join(' ')
    const submitted = await submitWithConfirm(makeHostTransport(name), prompt, {
      program: adapter.programKind,
      deadlineMs: START_PROMPT_DEADLINE_MS,
      log: logSubmit,
    })
    if (submitted !== 'confirmed') {
      console.warn(`[wake] ${name}: the start prompt could not be confirmed as submitted; it needs attention`)
      // The reconciler brings it online once the prompt is seen submitted (by hand).
      unsentStartPrompt.set(agent.id, prompt)
      status.set(agent.id, 'needs-attention')
      auditLifecycle('wake', actor, name, { cwd, sessionId, result: 'start-prompt-unconfirmed', ...promptNote })
      return ok({ agent: name, status: 'needs-attention', sessionId })
    }
  }

  status.set(agent.id, 'online')
  if (briefLine) watchMemoryFetch(agent.id, sessionId)
  auditLifecycle('wake', actor, name, { cwd, sessionId, ...promptNote, ...(briefLine ? { briefLine: true } : {}) })
  return ok({ agent: name, status: 'online', sessionId })
}

async function hibernateUnlocked(agent: Agent, actor: Actor): Promise<ServiceResult<LifecycleResult>> {
  const runtime = getRuntime()
  const name = agent.name
  // A plain hibernate or a restart cancels an open checkpoint request.
  sessionEnded(agent.id, 'hibernate')
  clearFlag(agent.id)
  unsentStartPrompt.delete(agent.id)
  // Revoke FIRST, so the agent can't act while it's shutting down.
  revokeAgent(agent.id)
  clearLiveStatus(agent.id)
  if (!(await runtime.sessionExists(name))) {
    status.set(agent.id, 'hibernated')
    return ok({ agent: name, status: 'hibernated' })
  }

  const adapter = resolveAdapter(agent)
  if ('exitSequence' in adapter && !isShell(await runtime.paneCurrentCommand(name))) {
    for (const step of adapter.exitSequence) {
      if (step.text) await runtime.sendText(name, step.text)
      if (step.key) await runtime.sendKeys(name, step.key)
      await sleep(step.waitMs ?? 150)
    }
    const deadline = Date.now() + HIBERNATE_WAIT_MS
    while (Date.now() < deadline && !isShell(await runtime.paneCurrentCommand(name))) {
      if (!(await runtime.sessionExists(name))) break
      await sleep(250)
    }
  }
  await runtime.killSession(name).catch(() => {})
  status.set(agent.id, 'hibernated')
  auditLifecycle('hibernate', actor, name)
  return ok({ agent: name, status: 'hibernated' })
}

export async function wake(idOrName: string, opts: WakeOptions, actor: Actor): Promise<ServiceResult<LifecycleResult>> {
  const agent = getAgent(idOrName)
  if (!agent) return notFound('Agent', idOrName)
  return withAgentLock(agent.id, async () => {
    const fresh = getAgent(agent.id) // may have changed while we waited for the lock
    if (!fresh) return notFound('Agent', idOrName)
    return wakeUnlocked(fresh, opts, actor)
  })
}

/**
 * Only for this session (a checkpoint's follow-up action): if the
 * agent's current session is a different one when the lock is taken, nothing
 * happens and the result is 409.
 */
export interface SessionGuard {
  expectSessionId?: string
}

function sessionChanged(agent: Agent, guard: SessionGuard): ServiceResult<never> | null {
  if (guard.expectSessionId === undefined || currentSessionId(agent.id) === guard.expectSessionId) return null
  return serviceError('invalid_state', `${agent.name}'s session changed, so the action for the earlier session was not run`, 409)
}

export async function hibernate(idOrName: string, actor: Actor, guard: SessionGuard = {}): Promise<ServiceResult<LifecycleResult>> {
  const agent = getAgent(idOrName)
  if (!agent) return notFound('Agent', idOrName)
  return withAgentLock(agent.id, async () => sessionChanged(agent, guard) ?? hibernateUnlocked(agent, actor))
}

/**
 * Hibernate, then wake. For orphaned, needs-attention and exited agents.
 * `opts` go to the wake (a scheduled task passes its prompt and directory).
 */
export async function restart(idOrName: string, actor: Actor, opts: WakeOptions = {}, guard: SessionGuard = {}): Promise<ServiceResult<LifecycleResult>> {
  const agent = getAgent(idOrName)
  if (!agent) return notFound('Agent', idOrName)
  return withAgentLock(agent.id, async () => {
    const changed = sessionChanged(agent, guard)
    if (changed) return changed
    const h = await hibernateUnlocked(agent, actor)
    if (h.status >= 400) return h
    auditLifecycle('restart', actor, agent.name)
    const fresh = getAgent(agent.id)
    if (!fresh) return notFound('Agent', idOrName)
    return wakeUnlocked(fresh, opts, actor)
  })
}
