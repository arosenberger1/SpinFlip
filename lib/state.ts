/**
 * Process-wide in-memory state. SpinFlip runs as one process with one module
 * graph, so plain module-level singletons are shared by every importer.
 * Nothing here survives a restart, by design: tokens must
 * not, and status is recomputed from tmux.
 */
import type { AgentActivity, AgentStatus } from '@shared/types'

export interface TokenRecord {
  agentId: string
  sessionId: string
  issuedAt: number
}

/** Session tokens, keyed by sha256(token) — never by the token itself. */
export const tokens = new Map<string, TokenRecord>()

/** Live status per agent id. */
export const status = new Map<string, AgentStatus>()

/** Last terminal-output time (ms since epoch) per tmux session name. */
export const sessionActivity = new Map<string, number>()

/** What each online agent is doing, read from its pane by the reconciler. */
export const activity = new Map<string, AgentActivity>()

/** Per-agent promise chains that serialize wake/hibernate. */
export const agentLocks = new Map<string, Promise<unknown>>()

/**
 * Attention flags per agent id: a reason shown on the card.
 * Separate from status on purpose: `needs-attention` would hold the delivery
 * worker's notices and make the scheduler restart the agent.
 */
export const attention = new Map<string, string>()

/**
 * Start prompts that a wake typed but couldn't confirm as submitted, per agent id
 * (the agent is left at `needs-attention`). The reconciler brings the agent back
 * online once a turn is seen running and this text has left the composer.
 */
export const unsentStartPrompt = new Map<string, string>()

/**
 * Called when an agent's session ends or is about to be replaced (hibernate,
 * restart, the session vanishing or exiting, deletion). The checkpoint module
 * registers here to cancel an open request, without lifecycle importing it.
 */
export const sessionEndHooks = new Set<(agentId: string, why: string) => void>()

export function sessionEnded(agentId: string, why: string): void {
  for (const hook of sessionEndHooks) hook(agentId, why)
}

/** Clear all in-memory state. Tests only. */
export function resetStateForTests(): void {
  tokens.clear()
  status.clear()
  sessionActivity.clear()
  activity.clear()
  agentLocks.clear()
  attention.clear()
  unsentStartPrompt.clear()
}
