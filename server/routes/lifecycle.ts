/**
 * Lifecycle routes. `:id` is an agent id or name. The operator and
 * agents may wake, hibernate and restart any agent. The audit
 * actor is the caller's address: `human`, or the calling agent's name.
 */
import type { Router, RouteContext } from '../router'
import { readJson, sendError, sendJson, sendResult } from '../http'
import { principalAddress } from '@lib/auth'
import { getAgent } from '@lib/agents'
import { getStatus, hibernate, restart, wake, type Actor } from '@lib/lifecycle'
import { effectiveContext } from '@lib/context-settings'
import { requestCheckpoint } from '@lib/checkpoint'

/** The caller for the audit log: its name, and its session when it is an agent. */
function actorOf(ctx: RouteContext): Actor | null {
  const name = principalAddress(ctx.principal!, (id) => getAgent(id)?.name)
  if (!name) return null
  return ctx.principal?.kind === 'agent' ? { name, sessionId: ctx.principal.sessionId } : name
}

export function registerLifecycleRoutes(router: Router): void {
  router.addRoute({
    method: 'POST',
    path: '/api/agents/:id/wake',
    auth: 'any',
    handler: async (ctx) => {
      const actor = actorOf(ctx)
      if (!actor) return sendError(ctx.res, 410, 'gone', 'The calling agent no longer exists')
      const body = await readJson<{ workingDirectory?: string }>(ctx.req)
      const opts = body.workingDirectory !== undefined ? { workingDirectory: body.workingDirectory } : {}
      sendResult(ctx.res, await wake(ctx.params.id, opts, actor))
    },
  })

  router.addRoute({
    method: 'POST',
    path: '/api/agents/:id/hibernate',
    auth: 'any',
    handler: async (ctx) => {
      const actor = actorOf(ctx)
      if (!actor) return sendError(ctx.res, 410, 'gone', 'The calling agent no longer exists')
      const body = await readJson<{ summary?: unknown }>(ctx.req)
      if (body.summary !== undefined && typeof body.summary !== 'boolean') {
        return sendError(ctx.res, 400, 'invalid_field', 'summary must be true or false')
      }
      const agent = getAgent(ctx.params.id)
      // Hibernate with summary: an online agent with memory on saves a checkpoint first.
      if (agent && body.summary !== false && getStatus(agent.id) === 'online' && effectiveContext(agent).memory.enabled) {
        const by = typeof actor === 'string' ? actor : actor.name
        const r = requestCheckpoint(agent, 'hibernate', `SpinFlip is about to hibernate you (asked by ${by}).`, async (sessionId) => {
          await hibernate(agent.id, actor, { expectSessionId: sessionId })
        })
        if (r.status >= 400) return sendResult(ctx.res, r)
        const { checkpointId, deadlineAt } = r.data as { checkpointId: string; deadlineAt: string }
        return sendJson(ctx.res, 202, { agent: agent.name, status: 'online', checkpointRequested: true, checkpointId, deadlineAt })
      }
      // A plain hibernate cancels an open checkpoint request and goes ahead.
      sendResult(ctx.res, await hibernate(ctx.params.id, actor))
    },
  })

  router.addRoute({
    method: 'POST',
    path: '/api/agents/:id/restart',
    auth: 'any',
    handler: async (ctx) => {
      const actor = actorOf(ctx)
      if (!actor) return sendError(ctx.res, 410, 'gone', 'The calling agent no longer exists')
      sendResult(ctx.res, await restart(ctx.params.id, actor))
    },
  })
}
