/**
 * Memory at wake. A wake of an agent with memory on
 * and a checkpoint starts with an instruction to run `spinflip brief`. It's an
 * instruction, not a gate: nothing waits for it. SpinFlip can only see that
 * the session fetched its brief, not that the agent read it; if no fetch comes
 * within the time limit, the agent gets an attention flag. Its status never
 * changes.
 */
import type { Agent } from '@shared/types'
import { getSettings } from '@lib/settings'
import { flag } from '@lib/attention'
import { hasBrief } from '@lib/brief'
import { sessionEndHooks } from '@lib/state'

export const BRIEF_LINE = 'Before acting on anything else, run `spinflip brief` to fetch your memory.'

/** The line to put before the start or task prompt, or '' when there's nothing to fetch. */
export function briefLineFor(agent: Agent): string {
  return hasBrief(agent) ? BRIEF_LINE : ''
}

interface Watch {
  sessionId: string
  timer: NodeJS.Timeout
}

const watches = new Map<string, Watch>()
let timeoutOverrideMs: number | null = null

sessionEndHooks.add((agentId) => stopWatch(agentId))

function stopWatch(agentId: string): void {
  const w = watches.get(agentId)
  if (w) clearTimeout(w.timer)
  watches.delete(agentId)
}

/** Start waiting for this session to fetch its memory (after a wake reached online). */
export function watchMemoryFetch(agentId: string, sessionId: string): void {
  stopWatch(agentId)
  const ms = timeoutOverrideMs ?? getSettings().checkpointTimeoutMin * 60_000
  const timer = setTimeout(() => {
    if (watches.get(agentId)?.sessionId !== sessionId) return
    watches.delete(agentId)
    flag(agentId, 'memory not fetched after wake')
  }, ms)
  timer.unref()
  watches.set(agentId, { sessionId, timer })
}

/** `spinflip brief` (or `memory show`) ran in this session. */
export function memoryFetched(agentId: string, sessionId: string): void {
  if (watches.get(agentId)?.sessionId === sessionId) stopWatch(agentId)
}

export function isWatchingMemoryFetch(agentId: string): boolean {
  return watches.has(agentId)
}

/** Tests only. */
export function setMemoryFetchTimeoutForTests(ms: number | null): void {
  timeoutOverrideMs = ms
}
