/**
 * The context threshold trigger.
 *
 * Each session starts armed. The first status-line report at or above the
 * agent's threshold, from an armed online agent with no checkpoint open, fires
 * the effective action, and the trigger disarms before anything is awaited, so
 * a burst of reports fires once.
 *
 * - Memory on: the checkpoint handshake runs first; the action follows the
 *   receipt (compact, restart or hibernate), for the same session only.
 * - Memory off: the compact command is typed straight away (restart and
 *   hibernate fall back to compact).
 *
 * A reset begins when a compact command is delivered, or when the new session
 * of a restart is online. Loop protection checks the first report after it:
 * after a compact, the first one whose value differs from the one that fired
 * (status lines repeat the old figure until the CLI has recomputed); after a
 * restart, the new session's first report. Still at or above the threshold:
 * an attention flag, and the trigger stays disarmed. A disarmed trigger re-arms
 * at a report below the threshold, which also clears this module's flags.
 * Settings are read again at each trigger; a change never cancels an action
 * already under way.
 */
import type { Agent, ThresholdAction } from '@shared/types'
import { getStatus, hibernate, restart } from '@lib/lifecycle'
import { effectiveContext } from '@lib/context-settings'
import { getProvider } from '@lib/providers'
import { currentSessionId } from '@lib/tokens'
import { deliverPrompt } from '@lib/notify'
import { audit } from '@lib/audit'
import { clearFlag, flag, getFlag } from '@lib/attention'
import { checkpointTimeoutMs, hasOpenCheckpoint, requestCheckpoint } from '@lib/checkpoint'

export const LOOP_FLAG = 'context is above the threshold right after a reset'
const ACTION_FLAG_PREFIX = 'threshold action failed: '

interface TriggerState {
  sessionId: string
  armed: boolean
  /** Waiting for the first report after a compact: the value that fired, to tell a fresh report from a repeat. */
  afterCompact: number | null
  /** The new session after a restart: its first report is checked. */
  afterRestart: boolean
}

const states = new Map<string, TriggerState>()
/** Agents whose next session comes from a threshold restart. */
const restartedBy = new Set<string>()

function stateFor(agentId: string, sessionId: string): TriggerState {
  let st = states.get(agentId)
  if (!st || st.sessionId !== sessionId) {
    st = { sessionId, armed: true, afterCompact: null, afterRestart: restartedBy.delete(agentId) }
    if (st.afterRestart) st.armed = false
    states.set(agentId, st)
  }
  return st
}

function clearOwnFlag(agentId: string): void {
  const f = getFlag(agentId)
  if (f && (f === LOOP_FLAG || f.startsWith(ACTION_FLAG_PREFIX) || f.startsWith('checkpoint not saved:'))) clearFlag(agentId)
}

/** Called for every status-line report (POST /api/status). */
export function onContextReport(agent: Agent, sessionId: string, contextPct: number | undefined): void {
  if (contextPct === undefined) return
  const st = stateFor(agent.id, sessionId)
  const ctx = effectiveContext(agent)
  const threshold = ctx.threshold.thresholdPct

  // Loop protection: the first report after a reset.
  if (st.afterRestart) {
    st.afterRestart = false
    if (contextPct >= threshold) return flag(agent.id, LOOP_FLAG)
    st.armed = true
    return
  }
  if (st.afterCompact !== null) {
    if (contextPct === st.afterCompact) return // the status line hasn't caught up yet
    st.afterCompact = null
    if (contextPct >= threshold) return flag(agent.id, LOOP_FLAG)
    st.armed = true
    return
  }

  if (!st.armed) {
    if (contextPct < threshold) {
      st.armed = true
      clearOwnFlag(agent.id)
    }
    return
  }
  const action = ctx.threshold.effectiveAction
  if (!action || contextPct < threshold || getStatus(agent.id) !== 'online' || hasOpenCheckpoint(agent.id)) return
  st.armed = false // before anything is awaited: one action per crossing
  fire(agent, st, action, contextPct, threshold, ctx.memory.enabled)
}

function fire(agent: Agent, st: TriggerState, action: ThresholdAction, pct: number, threshold: number, memory: boolean): void {
  const sessionId = st.sessionId
  const run = () => act(agent, st, action, pct, memory)
  if (!memory) {
    void run()
    return
  }
  const next = action === 'compact' ? 'compact your conversation' : action === 'restart' ? 'restart your session' : 'hibernate you'
  const r = requestCheckpoint(
    agent,
    'threshold',
    `Your context is at ${Math.round(pct)}% (threshold ${threshold}%). After you save, SpinFlip will ${next}.`,
    async (sid) => {
      if (sid === sessionId) await run()
    },
  )
  if (r.status >= 400) {
    // Couldn't even ask (e.g. the session just ended); try again at the next crossing.
    st.armed = true
  }
}

async function act(agent: Agent, st: TriggerState, action: ThresholdAction, pct: number, checkpoint: boolean): Promise<void> {
  const detail = { contextPct: Math.round(pct), action, checkpoint }
  let outcome: string
  if (action === 'compact') {
    const command = getProvider(agent.provider).compactCommand
    // Set before typing: the CLI may report its new figure before the delivery is confirmed.
    st.afterCompact = pct
    const r =
      command && currentSessionId(agent.id) === st.sessionId
        ? await deliverPrompt(agent.name, command, { priority: true, deadlineMs: checkpointTimeoutMs() })
        : { outcome: 'failed' as const, reason: command ? 'the session changed' : 'this provider has no compact command' }
    if (r.outcome === 'delivered') {
      outcome = 'done'
    } else if (r.outcome === 'unconfirmed') {
      outcome = 'compact_unconfirmed'
      flag(agent.id, `${ACTION_FLAG_PREFIX}the compact command could not be confirmed`)
    } else {
      outcome = 'compact_not_delivered'
      st.afterCompact = null
      flag(agent.id, `${ACTION_FLAG_PREFIX}the compact command wasn't delivered (${r.reason ?? r.outcome})`)
    }
  } else if (action === 'restart') {
    restartedBy.add(agent.id)
    const r = await restart(agent.id, 'spinflip', {}, { expectSessionId: st.sessionId })
    const status = (r.data as { status?: string } | undefined)?.status
    outcome = r.status < 400 && status === 'online' ? 'done' : 'restart_failed'
    if (outcome !== 'done') {
      restartedBy.delete(agent.id)
      flag(agent.id, `${ACTION_FLAG_PREFIX}the restart ${r.status < 400 ? `ended ${status}` : 'failed'}`)
    }
  } else {
    const r = await hibernate(agent.id, 'spinflip', { expectSessionId: st.sessionId })
    outcome = r.status < 400 ? 'done' : 'hibernate_failed'
    if (outcome !== 'done') flag(agent.id, `${ACTION_FLAG_PREFIX}the hibernate failed`)
  }
  audit('threshold_action', 'spinflip', { target: agent.name, detail: { ...detail, outcome } })
}

/** Tests only. */
export function resetThresholdsForTests(): void {
  states.clear()
  restartedBy.clear()
}
