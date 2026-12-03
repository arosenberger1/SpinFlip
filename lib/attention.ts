/**
 * Attention flags: a reason on an agent's card when memory or a
 * context threshold needs the operator. They never change the agent's status.
 * Cleared at the next wake or hibernate, by the operator, or (threshold flags)
 * when the trigger re-arms.
 */
import { attention } from '@lib/state'

export function flag(agentId: string, reason: string): void {
  attention.set(agentId, reason)
}

export function clearFlag(agentId: string): void {
  attention.delete(agentId)
}

export function getFlag(agentId: string): string | undefined {
  return attention.get(agentId)
}
