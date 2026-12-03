/** Team definition routes. */
import type { Router } from '../router'
import { readJson, sendError, sendJson, sendResult } from '../http'
import { addMember, createTeam, deleteTeam, getTeam, listTeams, removeMember, updateTeam } from '@lib/teams'
import { invalidField } from '@lib/service-errors'
import type { CreateTeamInput, Team, UpdateTeamInput } from '@shared/types'
import { teamView } from './views'

type Result = { status: number; data?: unknown }
const asView = (r: Result): Result => (r.status < 400 ? { status: r.status, data: teamView(r.data as Team) } : r)

export function registerTeamRoutes(router: Router): void {
  router.addRoute({
    method: 'GET',
    path: '/api/teams',
    auth: 'operator',
    handler: ({ res }) => sendJson(res, 200, { teams: listTeams().map(teamView) }),
  })

  router.addRoute({
    method: 'POST',
    path: '/api/teams',
    auth: 'operator',
    handler: async ({ req, res }) => {
      const r = await createTeam(await readJson<CreateTeamInput>(req))
      sendResult(res, asView(r))
    },
  })

  router.addRoute({
    method: 'GET',
    path: '/api/teams/:id',
    auth: 'any',
    handler: ({ res, params }) => {
      const t = getTeam(params.id)
      if (!t) sendError(res, 404, 'not_found', `Team '${params.id}' not found`)
      else sendJson(res, 200, teamView(t.team))
    },
  })

  router.addRoute({
    method: 'PATCH',
    path: '/api/teams/:id',
    auth: 'operator',
    handler: async ({ req, res, params }) => sendResult(res, asView(await updateTeam(params.id, await readJson<UpdateTeamInput>(req)))),
  })

  router.addRoute({
    method: 'DELETE',
    path: '/api/teams/:id',
    auth: 'operator',
    handler: async ({ res, params }) => sendResult(res, await deleteTeam(params.id)),
  })

  router.addRoute({
    method: 'POST',
    path: '/api/teams/:id/members',
    auth: 'operator',
    handler: async ({ req, res, params }) => {
      const body = await readJson<{ agentId?: unknown; move?: unknown }>(req)
      if (typeof body.agentId !== 'string' || !body.agentId) {
        sendResult(res, invalidField('agentId', 'agentId is required'))
        return
      }
      if (body.move !== undefined && typeof body.move !== 'boolean') {
        sendResult(res, invalidField('move', 'move must be true or false'))
        return
      }
      sendResult(res, asView(await addMember(params.id, body.agentId, { move: body.move === true })))
    },
  })

  router.addRoute({
    method: 'DELETE',
    path: '/api/teams/:id/members/:agentId',
    auth: 'operator',
    handler: async ({ res, params }) => sendResult(res, asView(await removeMember(params.id, params.agentId))),
  })
}
