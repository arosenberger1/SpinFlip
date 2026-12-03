/**
 * The brief: what `spinflip brief` prints for an agent at the
 * start of a session: its latest checkpoint (with memory on) and its unread
 * count. `spinflip memory show` prints the same text.
 */
import type { Agent } from '@shared/types'
import { latestCheckpoint } from '@lib/memory'
import { effectiveContext } from '@lib/context-settings'

export const EMPTY_BRIEF = 'Your brief is empty: no checkpoint.\n'

/** Does a wake have anything to point the agent at with `spinflip brief`? */
export function hasBrief(agent: Agent): boolean {
  return effectiveContext(agent).memory.enabled && !!latestCheckpoint(agent.id)
}

/** The text of `spinflip brief` for this agent. */
export function briefText(agent: Agent, unread: number): string {
  const parts: string[] = []
  const latest = effectiveContext(agent).memory.enabled ? latestCheckpoint(agent.id) : null
  if (latest) parts.push(`# Latest checkpoint (${latest.meta.createdAt.slice(0, 16).replace('T', ' ')} UTC, ${latest.meta.reason})\n\n${latest.text.trim()}`)
  if (unread > 0) parts.push(`Unread messages: ${unread} (run: spinflip inbox)`)
  return parts.length ? parts.join('\n\n') + '\n' : EMPTY_BRIEF
}
