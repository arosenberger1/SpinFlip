/**
 * The checkpoint handshake.
 *
 * 1. requestCheckpoint() opens a request bound to the agent's current session,
 *    holds its delivery queue (notices and scheduled prompts wait), and queues
 *    the request text as a priority item, so held work can't block it.
 * 2. The agent answers with `spinflip memory save --checkpoint <id>`;
 *    acceptCheckpoint() checks the id, the session and the text. The first
 *    rejection may be retried; the second fails the request.
 * 3. On success the request is closed at once (so it authorizes exactly one
 *    action), the checkpoint is stored, and only then does `then` run.
 *    `then` gets the bound session id and must act only on that session.
 * 4. One deadline, the checkpoint time limit from when the request opened,
 *    covers delivery and saving. Missing it, or a second rejection, sets an
 *    attention flag; the agent's status is untouched and `then` never runs.
 *
 * Requests live in memory only: after a server restart nothing is pending, and
 * nothing was destroyed, because the action always comes last.
 */
import type { Agent, CheckpointReason } from '@shared/types'
import { CHECKPOINT_SECTIONS, MAX_CHECKPOINT_CHARS } from '@shared/constants'
import { getAgent } from '@lib/agents'
import { getStatus } from '@lib/lifecycle'
import { currentSessionId } from '@lib/tokens'
import { getSettings } from '@lib/settings'
import { getLiveStatus } from '@lib/live-status'
import { deliverPrompt, hold, release } from '@lib/notify'
import { audit } from '@lib/audit'
import { flag } from '@lib/attention'
import { sessionEndHooks } from '@lib/state'
import { checkpointProblems, newCheckpointId, saveCheckpoint } from '@lib/memory'
import { ok, serviceError, type ServiceResult } from '@lib/service-errors'

export type FollowUp = (sessionId: string) => Promise<void>

interface OpenRequest {
  agentId: string
  agentName: string
  checkpointId: string
  sessionId: string
  reason: Exclude<CheckpointReason, 'manual'>
  deadlineAt: number
  rejections: number
  then: FollowUp
  queued: AbortController
  timer: NodeJS.Timeout
}

const open = new Map<string, OpenRequest>()
let timeoutOverrideMs: number | null = null
const timeoutMs = () => timeoutOverrideMs ?? getSettings().checkpointTimeoutMin * 60_000

/** The checkpoint time limit in milliseconds (the setting, or a test override). */
export function checkpointTimeoutMs(): number {
  return timeoutMs()
}

sessionEndHooks.add((agentId, why) => cancelCheckpoint(agentId, why))

export function hasOpenCheckpoint(agentId: string): boolean {
  return open.has(agentId)
}

/**
 * What the agent sees: one line, starting with a tag it can recognise. One
 * line on purpose: a CLI that submits at every newline (as the fake agent does)
 * would otherwise act on the first line while the rest is still being typed.
 */
export function requestText(checkpointId: string, why: string): string {
  return [
    `[SPINFLIP CHECKPOINT ${checkpointId}] ${why}`,
    `Save a checkpoint of your work now, then stop and wait: spinflip memory save --checkpoint ${checkpointId} --file <path> (or pipe the text on stdin).`,
    `Use these ## sections, in this order (a section may say "None"): ${CHECKPOINT_SECTIONS.join(', ')}. In Keep, copy the previous checkpoint's Keep section and add what you learned.`,
    `At most ${MAX_CHECKPOINT_CHARS.toLocaleString('en-US')} characters, and no keys, tokens or passwords. Run spinflip help to see the template.`,
  ].join(' ')
}

/**
 * Open a checkpoint request for an online agent. `why` is shown to the agent;
 * `then` runs once the checkpoint is stored.
 */
export function requestCheckpoint(
  agent: Agent,
  reason: Exclude<CheckpointReason, 'manual'>,
  why: string,
  then: FollowUp,
): ServiceResult<{ checkpointId: string; deadlineAt: string }> {
  if (open.has(agent.id)) return serviceError('invalid_state', `A checkpoint is already in progress for ${agent.name}`, 409)
  const sessionId = currentSessionId(agent.id)
  if (getStatus(agent.id) !== 'online' || !sessionId) return serviceError('invalid_state', `${agent.name} isn't online, so it can't save a checkpoint`, 409)
  const checkpointId = newCheckpointId()
  const limitMs = timeoutMs()
  const deadlineAt = Date.now() + limitMs
  const req: OpenRequest = {
    agentId: agent.id,
    agentName: agent.name,
    checkpointId,
    sessionId,
    reason,
    deadlineAt,
    rejections: 0,
    then,
    queued: new AbortController(),
    timer: setTimeout(() => fail(req, `no checkpoint was saved within ${Math.round(limitMs / 60_000)} minutes`), limitMs),
  }
  req.timer.unref()
  open.set(agent.id, req)
  hold(agent.name)
  void deliverPrompt(agent.name, requestText(checkpointId, why), { deadlineMs: limitMs, priority: true, signal: req.queued.signal }).then((r) => {
    // An unconfirmed request may have reached the agent. Keep its save window open.
    if (r.outcome === 'failed' && open.get(agent.id) === req) fail(req, `the request could not be delivered: ${r.reason ?? 'unknown'}`)
  })
  return ok({ checkpointId, deadlineAt: new Date(deadlineAt).toISOString() })
}

/** End a request: stop the timer, drop it from the queue if it's still there, and release the hold. */
function close(req: OpenRequest): void {
  if (open.get(req.agentId) === req) open.delete(req.agentId)
  clearTimeout(req.timer)
  req.queued.abort()
}

function fail(req: OpenRequest, why: string): void {
  if (open.get(req.agentId) !== req) return
  close(req)
  flag(req.agentId, `checkpoint not saved: ${why}`)
  audit('checkpoint_failed', 'spinflip', { target: req.agentName, detail: { checkpoint: req.checkpointId, reason: req.reason, why } })
  release(req.agentName)
}

/** Cancel an open request (plain hibernate, restart, the session ending, deletion). */
export function cancelCheckpoint(agentId: string, why: string): void {
  const req = open.get(agentId)
  if (!req) return
  close(req)
  audit('checkpoint_cancelled', 'spinflip', { target: req.agentName, detail: { checkpoint: req.checkpointId, reason: req.reason, why } })
  release(req.agentName)
}

/**
 * A save answering a request (`spinflip memory save --checkpoint <id>`).
 * Only from the session the request is bound to; closes it before replying.
 */
export function acceptCheckpoint(agent: Agent, sessionId: string, checkpointId: string, text: unknown): ServiceResult<{ checkpointId: string; saved: true }> {
  const req = open.get(agent.id)
  if (!req || req.checkpointId !== checkpointId) {
    return serviceError('invalid_state', `There is no open checkpoint request ${checkpointId} for ${agent.name}`, 409)
  }
  if (req.sessionId !== sessionId) return serviceError('invalid_state', `Checkpoint ${checkpointId} was requested from another session`, 409)
  const problems = checkpointProblems(text)
  if (problems.length) {
    req.rejections++
    audit('checkpoint_rejected', agent.name, {
      sessionId,
      target: agent.name,
      detail: { checkpoint: checkpointId, reason: req.reason, problems: problems.length },
    })
    const last = req.rejections >= 2
    if (last) fail(req, 'it was rejected twice')
    return serviceError('validation_failed', `${problems.join('; ')}${last ? ' (rejected twice: the checkpoint failed)' : ' (fix it and save again)'}`, 400, {
      details: { problems, retry: !last },
    })
  }
  // Closed before anything else, so a repeat save with this id is refused.
  close(req)
  const meta = saveCheckpoint(agent.id, {
    id: checkpointId,
    text: text as string,
    reason: req.reason,
    sessionId,
    contextPct: getLiveStatus(agent.id)?.contextPct,
  })
  audit('checkpoint_saved', agent.name, { sessionId, target: agent.name, detail: { checkpoint: meta.id, reason: meta.reason } })
  // The follow-up runs after the reply is sent.
  setImmediate(() => {
    void runFollowUp(req)
  })
  return ok({ checkpointId, saved: true as const }, 201)
}

async function runFollowUp(req: OpenRequest): Promise<void> {
  try {
    if (!getAgent(req.agentId)) return
    await req.then(req.sessionId)
  } catch (err) {
    console.error(`[checkpoint] the action after ${req.checkpointId} failed:`, err)
    flag(req.agentId, `the action after checkpoint ${req.checkpointId} failed`)
  } finally {
    release(req.agentName)
  }
}

/** Tests only: a checkpoint time limit in milliseconds (null: the setting). */
export function setCheckpointTimeoutForTests(ms: number | null): void {
  timeoutOverrideMs = ms
}

/** Tests only. */
export function resetCheckpointsForTests(): void {
  for (const req of open.values()) close(req)
  open.clear()
}
