/** Agent definition routes. */
import type { Router } from '../router'
import { readJson, sendError, sendResult, sendJson } from '../http'
import { createAgent, deleteAgent, getAgent, listAgents, updateAgent } from '@lib/agents'
import type { CreateAgentInput, UpdateAgentInput } from '@shared/types'
import { agentView } from './views'
import { listProviders } from '@lib/providers'

export function registerAgentRoutes(router: Router): void {
  router.addRoute({
    method: 'GET',
    path: '/api/providers',
    auth: 'operator',
    handler: ({ res }) =>
      sendJson(res, 200, { providers: listProviders().map((p) => ({ id: p.id, permissionModes: p.permissionModes, canCompact: !!p.compactCommand })) }),
  })

  router.addRoute({
    method: 'GET',
    path: '/api/agents',
    auth: 'operator',
    handler: ({ res }) => sendJson(res, 200, { agents: listAgents().map(agentView) }),
  })

  router.addRoute({
    method: 'POST',
    path: '/api/agents',
    auth: 'operator',
    handler: async ({ req, res }) => {
      const r = await createAgent(await readJson<CreateAgentInput>(req))
      sendResult(res, r.status < 400 ? { status: r.status, data: agentView(r.data as never) } : r)
    },
  })

  router.addRoute({
    method: 'GET',
    path: '/api/agents/:id',
    auth: 'any',
    handler: ({ res, params }) => {
      const a = getAgent(params.id)
      if (!a) sendError(res, 404, 'not_found', `Agent '${params.id}' not found`)
      else sendJson(res, 200, agentView(a))
    },
  })

  router.addRoute({
    method: 'PATCH',
    path: '/api/agents/:id',
    auth: 'operator',
    handler: async ({ req, res, params }) => {
      const r = await updateAgent(params.id, await readJson<UpdateAgentInput>(req))
      sendResult(res, r.status < 400 ? { status: r.status, data: agentView(r.data as never) } : r)
    },
  })

  router.addRoute({
    method: 'DELETE',
    path: '/api/agents/:id',
    auth: 'operator',
    handler: async ({ res, params }) => sendResult(res, await deleteAgent(params.id)),
  })
}
