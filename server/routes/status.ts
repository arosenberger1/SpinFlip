/**
 * POST /api/status: an agent's CLI reports what its status line shows (model,
 * context use, run state), through bin/spinflip-statusline.mjs and the
 * session's own token. The reply carries what the footer line needs.
 */
import type { Router } from '../router'
import { readJson, sendError, sendJson } from '../http'
import { getAgent } from '@lib/agents'
import { unreadCount } from '@lib/messages'
import { teamForAgent } from '@lib/teams'
import { sanitizeReport, setLiveStatus } from '@lib/live-status'
import { onContextReport } from '@lib/threshold'
import type { StatusReply } from '@shared/types'

export function registerStatusRoutes(router: Router): void {
  router.addRoute({
    method: 'POST',
    path: '/api/status',
    auth: 'any',
    handler: async ({ req, res, principal }) => {
      if (principal?.kind !== 'agent') return sendError(res, 403, 'forbidden', 'Only an agent session reports a status line')
      const agent = getAgent(principal.agentId)
      if (!agent) return sendError(res, 410, 'gone', 'This agent no longer exists')
      // Bad JSON (400) and oversized bodies (413) are answered by the router.
      const report = sanitizeReport(await readJson(req, 16_384))
      setLiveStatus(agent.id, report)
      // The context threshold acts on the report after it's answered.
      setImmediate(() => onContextReport(agent, principal.sessionId, report.contextPct))
      const reply: StatusReply = { unread: unreadCount(agent.name) }
      const team = teamForAgent(agent.id)
      if (team) reply.team = team.name
      const role = team?.roles?.[agent.id]
      if (role) reply.role = role
      sendJson(res, 200, reply)
    },
  })
}
