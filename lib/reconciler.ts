/**
 * Status reconciler. Every 2 seconds, line each agent's
 * in-memory status up with tmux:
 *   no session                        → hibernated (any token revoked)
 *   session, no token                 → orphaned (e.g. it survived a server restart)
 *   session + token, pane at a shell  → exited (token revoked; stays exited while at the shell)
 *   needs-attention after an unconfirmed start prompt, and now a turn is running
 *   with that prompt gone from the composer → online (it was submitted by hand)
 * For each online agent it also reads the visible pane for its activity:
 * waiting (a permission or question prompt is open), working (a turn is running)
 * or ready.
 * Agents in `waking`, or with a wake/hibernate in progress, are left alone.
 * Each tick also re-reads agents.json and teams.json if they changed by hand.
 */
import type { Agent, AgentActivity } from '@shared/types'
import { listAgents } from '@lib/agents'
import { listTeams } from '@lib/teams'
import { getRuntime, type AgentRuntime } from '@lib/agent-runtime'
import { activity, agentLocks, sessionEnded, status, unsentStartPrompt } from '@lib/state'
import { hasToken, revokeAgent } from '@lib/tokens'
import { isShell } from '@lib/lifecycle'
import { getProvider, paneHasBlockingPrompt, type ProviderAdapter } from '@lib/providers'
import { isSubmitConfirmed, paneShowsTurnRunning } from '@lib/tmux-submit'

export const RECONCILE_INTERVAL_MS = 2000

export async function reconcileOnce(): Promise<void> {
  const agents = listAgents() // also picks up hand edits (storeFor → checkForChanges)
  listTeams()
  const runtime = getRuntime()
  const sessions = new Set(await runtime.listSessionNames())
  const known = new Set(agents.map((a) => a.id))
  for (const id of status.keys()) if (!known.has(id)) status.delete(id)
  for (const id of activity.keys()) if (!known.has(id)) activity.delete(id)

  for (const agent of agents) {
    if (agentLocks.has(agent.id) || status.get(agent.id) === 'waking') continue
    if (!sessions.has(agent.name)) {
      revokeAgent(agent.id)
      if (status.get(agent.id) !== 'hibernated') sessionEnded(agent.id, 'the session ended')
      status.set(agent.id, 'hibernated')
      continue
    }
    if (!hasToken(agent.id)) {
      // An exited agent's token was revoked when it exited; it stays exited
      // while its pane is still at the shell, rather than turning orphaned.
      if (status.get(agent.id) === 'exited' && isShell(await runtime.paneCurrentCommand(agent.name))) continue
      sessionEnded(agent.id, 'the session lost its token')
      status.set(agent.id, 'orphaned')
      continue
    }
    if (isShell(await runtime.paneCurrentCommand(agent.name))) {
      revokeAgent(agent.id)
      sessionEnded(agent.id, 'the CLI exited')
      status.set(agent.id, 'exited')
      continue
    }
    // A live session with a token is online, unless wake judged it needs attention.
    const current = status.get(agent.id)
    if (current === undefined || current === 'hibernated' || current === 'exited' || current === 'orphaned') status.set(agent.id, 'online')
    else if (current === 'needs-attention') await onlineIfPromptSubmitted(agent, runtime)
    if (status.get(agent.id) === 'online') await readActivity(agent, runtime)
    else activity.delete(agent.id)
  }
}

/** An online agent's activity, from its visible pane. */
export function paneActivity(adapter: ProviderAdapter, pane: string): AgentActivity {
  if (paneHasBlockingPrompt(adapter, pane)) return 'waiting'
  if (paneShowsTurnRunning(adapter.programKind, pane)) return 'working'
  return 'ready'
}

async function readActivity(agent: Agent, runtime: AgentRuntime): Promise<void> {
  try {
    const found = paneActivity(getProvider(agent.provider), await runtime.capturePane(agent.name))
    // A lifecycle call may have started while the pane was read.
    if (!agentLocks.has(agent.id) && status.get(agent.id) === 'online') activity.set(agent.id, found)
  } catch {
    activity.delete(agent.id) // an unknown provider, or the session went away mid-read
  }
}

/**
 * Wake couldn't confirm the start prompt, so the agent is at needs-attention and
 * gets no notices. Recovery requires a running turn, no blocking prompt, and a
 * visible composer that no longer holds the start prompt. A needs-attention
 * agent whose CLI never got ready is left for the operator to restart.
 */
async function onlineIfPromptSubmitted(agent: Agent, runtime: AgentRuntime): Promise<void> {
  const prompt = unsentStartPrompt.get(agent.id)
  if (prompt === undefined) return
  let adapter: ProviderAdapter
  try {
    adapter = getProvider(agent.provider)
  } catch {
    return
  }
  const pane = await runtime.capturePane(agent.name)
  if (paneHasBlockingPrompt(adapter, pane) || !isSubmitConfirmed(adapter.programKind, pane, prompt, false)) return
  // A lifecycle call may have started while the pane was read.
  if (agentLocks.has(agent.id) || status.get(agent.id) !== 'needs-attention') return
  unsentStartPrompt.delete(agent.id)
  status.set(agent.id, 'online')
  console.warn(`[reconcile] ${agent.name}: its start prompt was submitted in the terminal; online again`)
}

export interface Reconciler {
  stop(): void
}

/** Tick every RECONCILE_INTERVAL_MS (the server runs one pass itself at startup). Ticks never overlap. */
export function startReconciler(intervalMs = RECONCILE_INTERVAL_MS): Reconciler {
  let running = false
  const tick = async () => {
    if (running) return
    running = true
    try {
      await reconcileOnce()
    } catch (err) {
      console.error('[reconciler] tick failed:', err)
    } finally {
      running = false
    }
  }
  const timer = setInterval(() => void tick(), intervalMs)
  timer.unref()
  return { stop: () => clearInterval(timer) }
}
