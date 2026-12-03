/**
 * Messaging routes. The sender is always the authenticated caller:
 * a request body with `from` is rejected outright.
 */
import type { Router, RouteContext } from '../router'
import { readJson, sendError, sendJson, sendResult } from '../http'
import { principalAddress } from '@lib/auth'
import { getAgent } from '@lib/agents'
import { getMessage, inbox, markRead, reply, send, teamLog, type StoredMessage } from '@lib/messages'
import { audit, auditForTeam, type AuditRow } from '@lib/audit'
import { notifyAgent } from '@lib/notify'
import { InvalidCursorError } from '@lib/db'
import { HUMAN_ADDRESS } from '@lib/names'
import type { Message, SendMessageInput, SendMessageResult } from '@shared/types'

function sender(ctx: RouteContext): string | null {
  return principalAddress(ctx.principal!, (id) => getAgent(id)?.name)
}

function pageOpts(ctx: RouteContext): { limit?: number; cursor?: string | null } {
  const limit = ctx.query.get('limit')
  return { limit: limit ? Number(limit) : undefined, cursor: ctx.query.get('cursor') }
}

/** Run a paginated read, turning a bad cursor into 400. */
function paged<T>(ctx: RouteContext, fn: () => T | null, notFoundWhat?: string): void {
  try {
    const page = fn()
    if (page === null) return sendError(ctx.res, 404, 'not_found', `${notFoundWhat ?? 'Item'} '${ctx.params.id}' not found`)
    sendJson(ctx.res, 200, page)
  } catch (err) {
    if (err instanceof InvalidCursorError) return sendError(ctx.res, 400, 'invalid_cursor', err.message)
    throw err
  }
}

/** After a successful send: one audit row, and a terminal notice per agent recipient. */
function afterSend(ctx: RouteContext, from: string, to: string, subject: string, result: SendMessageResult & { stored: StoredMessage[] }): void {
  const sessionId = ctx.principal?.kind === 'agent' ? ctx.principal.sessionId : undefined
  audit('send', from, {
    sessionId,
    target: to,
    messageId: result.ids[0],
    detail: { recipients: result.stored.map((m) => m.to), broadcastId: result.broadcastId },
  })
  for (const m of result.stored) {
    if (m.to !== HUMAN_ADDRESS) notifyAgent(m.to, { id: m.id, from, subject })
  }
}

function publicResult(r: SendMessageResult & { stored?: unknown }): SendMessageResult {
  const out: SendMessageResult = { ids: r.ids }
  if (r.broadcastId) out.broadcastId = r.broadcastId
  return out
}

const auditView = (r: AuditRow) => ({
  id: r.id,
  ts: r.ts,
  actor: r.actor,
  sessionId: r.session_id,
  action: r.action,
  target: r.target,
  messageId: r.message_id,
  detail: r.detail ? JSON.parse(r.detail) : null,
})

export function registerMessageRoutes(router: Router): void {
  router.addRoute({
    method: 'POST',
    path: '/api/messages',
    auth: 'any',
    handler: async (ctx) => {
      const from = sender(ctx)
      if (!from) return sendError(ctx.res, 410, 'gone', 'The calling agent no longer exists')
      const body = await readJson<SendMessageInput & { from?: unknown }>(ctx.req)
      if (!body || typeof body !== 'object' || Array.isArray(body)) return sendError(ctx.res, 400, 'invalid_request', 'Expected a JSON object')
      if ('from' in body) {
        return sendError(ctx.res, 400, 'from_not_allowed', 'Do not send `from`: the server sets the sender from your credentials')
      }
      const r = send({ fromAddr: from, to: body.to, subject: body.subject, body: body.body, priority: body.priority, inReplyTo: body.inReplyTo })
      if (r.status >= 400) return sendResult(ctx.res, r)
      const data = r.data as SendMessageResult & { stored: StoredMessage[] }
      afterSend(ctx, from, body.to, body.subject, data)
      sendJson(ctx.res, 201, publicResult(data))
    },
  })

  // Registered before /api/messages/:id so `inbox` isn't taken for an id.
  router.addRoute({
    method: 'GET',
    path: '/api/messages/inbox',
    auth: 'any',
    handler: (ctx) => {
      const me = sender(ctx)
      if (!me) return sendError(ctx.res, 410, 'gone', 'The calling agent no longer exists')
      paged(ctx, () => inbox(me, { ...pageOpts(ctx), unreadOnly: ctx.query.get('unread') === '1' }))
    },
  })

  router.addRoute({
    method: 'GET',
    path: '/api/messages/:id',
    auth: 'any',
    handler: (ctx) => {
      const me = sender(ctx)
      if (!me) return sendError(ctx.res, 410, 'gone', 'The calling agent no longer exists')
      sendResult(ctx.res, markRead(ctx.params.id, me))
    },
  })

  router.addRoute({
    method: 'POST',
    path: '/api/messages/:id/reply',
    auth: 'any',
    handler: async (ctx) => {
      const me = sender(ctx)
      if (!me) return sendError(ctx.res, 410, 'gone', 'The calling agent no longer exists')
      const body = await readJson<{ body?: unknown; from?: unknown }>(ctx.req)
      if (body && typeof body === 'object' && 'from' in body) {
        return sendError(ctx.res, 400, 'from_not_allowed', 'Do not send `from`: the server sets the sender from your credentials')
      }
      const r = reply(ctx.params.id, me, body?.body as string)
      if (r.status >= 400) return sendResult(ctx.res, r)
      const data = r.data as SendMessageResult & { stored: StoredMessage[] }
      const sent = getMessage(data.ids[0], me).data as Message
      afterSend(ctx, me, sent.to, sent.subject, data)
      sendJson(ctx.res, 201, publicResult(data))
    },
  })

  router.addRoute({
    method: 'GET',
    path: '/api/teams/:id/messages',
    auth: 'operator',
    handler: (ctx) => paged(ctx, () => teamLog(ctx.params.id, pageOpts(ctx)), 'Team'),
  })

  router.addRoute({
    method: 'GET',
    path: '/api/teams/:id/audit',
    auth: 'operator',
    handler: (ctx) =>
      paged(
        ctx,
        () => {
          const page = auditForTeam(ctx.params.id, pageOpts(ctx))
          return page ? { items: page.items.map(auditView), nextCursor: page.nextCursor } : null
        },
        'Team',
      ),
  })
}
