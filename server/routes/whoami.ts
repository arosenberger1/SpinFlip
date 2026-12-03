/** GET /api/whoami and GET /api/definitions/health. */
import type { Router } from '../router'
import { sendError, sendJson } from '../http'
import { principalAddress } from '@lib/auth'
import { agentsHealth, getAgent } from '@lib/agents'
import { listTeams, teamForAgent, teamsHealth } from '@lib/teams'
import { schedulesHealth } from '@lib/schedules'
import { settingsHealth } from '@lib/settings'
import type { WhoAmI } from '@shared/types'

export function registerWhoamiRoutes(router: Router): void {
  router.addRoute({
    method: 'GET',
    path: '/api/whoami',
    auth: 'any',
    handler: ({ res, principal }) => {
      const p = principal!
      const name = principalAddress(p, (id) => getAgent(id)?.name)
      if (!name) {
        // The token is live but its agent was deleted from agents.json.
        sendError(res, 410, 'gone', 'This agent no longer exists')
        return
      }
      const body: WhoAmI = { kind: p.kind, name }
      if (p.kind === 'operator') body.teams = listTeams().map((t) => t.name)
      else {
        const team = teamForAgent(p.agentId)
        if (team) body.team = team.name
        const role = team?.roles?.[p.agentId]
        if (role) body.role = role
      }
      sendJson(res, 200, body)
    },
  })

  router.addRoute({
    method: 'GET',
    path: '/api/definitions/health',
    auth: 'operator',
    handler: ({ res }) => sendJson(res, 200, { agents: agentsHealth(), teams: teamsHealth(), schedules: schedulesHealth(), settings: settingsHealth() }),
  })
}
