/**
 * Memory routes. Agents save and fetch their
 * own memory; the operator reads every agent's checkpoints. Every write is
 * audited, without its text. `GET /api/brief` is the agent's startup context;
 * `GET /api/memory/show` is kept as an alias.
 */
import type { Router, RouteContext } from '../router'
import { readJson, sendError, sendJson, sendResult } from '../http'
import { getAgent } from '@lib/agents'
import { unreadCount } from '@lib/messages'
import { getLiveStatus } from '@lib/live-status'
import { audit } from '@lib/audit'
import { effectiveContext } from '@lib/context-settings'
import { checkpointProblems, listCheckpoints, newCheckpointId, readCheckpoint, saveCheckpoint } from '@lib/memory'
import type { Agent } from '@shared/types'
import { acceptCheckpoint } from '@lib/checkpoint'
import { clearFlag } from '@lib/attention'
import { memoryFetched } from '@lib/memory-wake'
import { briefText } from '@lib/brief'

/** Checkpoints are at most 16,000 characters; allow multi-byte text. */
const MAX_BODY = 160_000

/** The calling agent and its session, or null after answering the request. */
function callingAgent(ctx: RouteContext): { agent: Agent; sessionId: string } | null {
  const p = ctx.principal
  if (p?.kind !== 'agent') {
    sendError(ctx.res, 403, 'forbidden', 'Only an agent session has its own memory')
    return null
  }
  const agent = getAgent(p.agentId)
  if (!agent) {
    sendError(ctx.res, 410, 'gone', 'This agent no longer exists')
    return null
  }
  return { agent, sessionId: p.sessionId }
}

export function registerMemoryRoutes(router: Router): void {
  router.addRoute({
    method: 'POST',
    path: '/api/memory/checkpoints',
    auth: 'any',
    handler: async (ctx) => {
      const caller = callingAgent(ctx)
      if (!caller) return
      const { agent, sessionId } = caller
      const body = await readJson<{ text?: unknown; checkpointId?: unknown }>(ctx.req, MAX_BODY)
      // An answer to a checkpoint request: a settings change while it's open doesn't cancel it.
      if (body.checkpointId !== undefined) {
        if (typeof body.checkpointId !== 'string')
          return sendJson(ctx.res, 400, { error: { code: 'invalid_field', message: 'checkpointId must be a string', field: 'checkpointId' } })
        return sendResult(ctx.res, acceptCheckpoint(agent, sessionId, body.checkpointId, body.text))
      }
      if (!effectiveContext(agent).memory.enabled) {
        return sendError(ctx.res, 409, 'memory_off', `Memory is off for ${agent.name}, so checkpoints aren't saved`)
      }
      const problems = checkpointProblems(body.text)
      if (problems.length) {
        audit('checkpoint_rejected', agent.name, { sessionId, target: agent.name, detail: { reason: 'manual', problems: problems.length } })
        return sendJson(ctx.res, 400, { error: { code: 'validation_failed', message: problems.join('; '), details: { problems } } })
      }
      const meta = saveCheckpoint(agent.id, {
        id: newCheckpointId(),
        text: body.text as string,
        reason: 'manual',
        sessionId,
        contextPct: getLiveStatus(agent.id)?.contextPct,
      })
      audit('checkpoint_saved', agent.name, { sessionId, target: agent.name, detail: { checkpoint: meta.id, reason: meta.reason } })
      sendJson(ctx.res, 201, { checkpointId: meta.id, saved: true })
    },
  })

  // The brief counts as the memory fetch after a wake.
  for (const p of ['/api/brief', '/api/memory/show']) {
    router.addRoute({
      method: 'GET',
      path: p,
      auth: 'any',
      handler: (ctx) => {
        const caller = callingAgent(ctx)
        if (!caller) return
        const { agent, sessionId } = caller
        memoryFetched(agent.id, sessionId)
        sendJson(ctx.res, 200, { text: briefText(agent, unreadCount(agent.name)) })
      },
    })
  }

  router.addRoute({
    method: 'DELETE',
    path: '/api/agents/:id/attention',
    auth: 'operator',
    handler: ({ res, params }) => {
      const agent = getAgent(params.id)
      if (!agent) return sendError(res, 404, 'not_found', `Agent '${params.id}' not found`)
      clearFlag(agent.id)
      sendJson(res, 200, { agent: agent.name, cleared: true })
    },
  })

  router.addRoute({
    method: 'GET',
    path: '/api/agents/:id/checkpoints',
    auth: 'operator',
    handler: ({ res, params }) => {
      const agent = getAgent(params.id)
      if (!agent) return sendError(res, 404, 'not_found', `Agent '${params.id}' not found`)
      sendJson(res, 200, { checkpoints: listCheckpoints(agent.id) })
    },
  })

  router.addRoute({
    method: 'GET',
    path: '/api/agents/:id/checkpoints/:checkpointId',
    auth: 'operator',
    handler: ({ res, params }) => {
      const agent = getAgent(params.id)
      if (!agent) return sendError(res, 404, 'not_found', `Agent '${params.id}' not found`)
      const c = readCheckpoint(agent.id, params.checkpointId)
      if (!c) return sendError(res, 404, 'not_found', `Checkpoint '${params.checkpointId}' not found`)
      sendJson(res, 200, { ...c.meta, text: c.text })
    },
  })
}
