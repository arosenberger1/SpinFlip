/**
 * Teams repository: $SPINFLIP_HOME/teams.json.
 * A team holds up to maxTeamSize agent ids; an agent is in at most one team.
 * Adding an agent that's in another team needs `move: true`.
 * Member ids that don't match an agent are kept and reported as warnings.
 */
import crypto from 'crypto'
import type { Agent, CreateTeamInput, DefinitionsHealth, Team, UpdateTeamInput } from '@shared/types'
import { getConfig } from '@lib/config'
import { nowIso } from '@lib/db'
import { isValidTeamName } from '@lib/names'
import { MAX_ROLE_CHARS } from '@shared/constants'
import { invalidField, missingField, nameTaken, notFound, ok, serviceError, type ServiceResult } from '@lib/service-errors'
import type { ValidationResult } from '@lib/json-store'
import { isUuid, optionalString, storeErrorResult, storeFor } from '@lib/definitions'
import { getAgent, listAgents } from '@lib/agents'

export interface TeamsFile {
  version: 1
  teams: Team[]
}

/** A team with its member ids resolved to agents. */
export interface TeamWithMembers {
  team: Team
  members: Agent[]
  /** Member ids with no matching agent (left out of `members`). */
  unknownMemberIds: string[]
}

const UNKNOWN_MEMBER = 'unknown agent id'

/** Why a role label is invalid, or null: one line, no control characters, at most MAX_ROLE_CHARS. */
export function roleProblem(role: unknown): string | null {
  if (typeof role !== 'string') return 'must be a string'
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(role)) return 'must be one line with no control characters'
  if (role.trim() !== role) return 'must not start or end with spaces'
  if (!role) return 'must not be empty'
  if (role.length > MAX_ROLE_CHARS) return `must be at most ${MAX_ROLE_CHARS} characters`
  return null
}

/** Keys that development builds wrote on teams and this version doesn't use; dropped when a team is saved. */
const RETIRED_KEYS = ['roleIds', 'memory', 'contextThreshold'] as const

/** Drop role labels of agents that are no longer members, an empty map (roles follow membership) and retired keys. */
function pruneRoles(t: Team): void {
  for (const k of RETIRED_KEYS) delete (t as Team & Partial<Record<(typeof RETIRED_KEYS)[number], unknown>>)[k]
  if (!t.roles) return
  for (const id of Object.keys(t.roles)) if (!t.agentIds.includes(id)) delete t.roles[id]
  if (!Object.keys(t.roles).length) delete t.roles
}

/**
 * Check and normalize a roles input: keys are agent ids or names, labels are
 * trimmed and empty ones dropped. Returns the map by agent id, or an error.
 */
function resolveRoles(input: unknown): Record<string, string> | ServiceResult<never> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalidField('roles', 'roles must be an object of member to role')
  const out: Record<string, string> = {}
  for (const [ref, raw] of Object.entries(input as Record<string, unknown>)) {
    const agent = getAgent(ref)
    if (!agent) return notFound('Agent', ref)
    if (typeof raw !== 'string') return invalidField('roles', `the role of ${agent.name} must be a string`)
    const role = raw.trim()
    if (!role) continue
    const p = roleProblem(role)
    if (p) return invalidField('roles', `the role of ${agent.name} ${p}`)
    out[agent.id] = role
  }
  return out
}

const KEY_ORDER = ['version', 'teams', 'id', 'name', 'description', 'leadAgentId', 'agentIds', 'roles', 'createdAt', 'updatedAt']

export function validateTeamsFile(raw: unknown): ValidationResult<TeamsFile> {
  const errors: string[] = []
  const warnings: string[] = []
  const v = raw as Partial<TeamsFile> | null
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, errors: ['must be an object'], warnings }
  if (v.version !== 1) errors.push('version must be 1')
  if (!Array.isArray(v.teams)) return { ok: false, errors: [...errors, 'teams must be an array'], warnings }

  const max = getConfig().maxTeamSize
  const knownAgentIds = new Set(listAgents().map((a) => a.id))
  const ids = new Set<string>()
  const names = new Set<string>()
  /** Agent id -> the name of the first team that lists it (one team per agent). */
  const memberOf = new Map<string, string>()
  v.teams.forEach((t, i) => {
    const where = `teams[${i}]${t && typeof t === 'object' && typeof t.name === 'string' ? ` (${t.name})` : ''}`
    if (!t || typeof t !== 'object') {
      errors.push(`${where}: must be an object`)
      return
    }
    if (!isUuid(t.id)) errors.push(`${where}.id: must be a uuid`)
    else if (ids.has(t.id)) errors.push(`${where}.id: duplicate id ${t.id}`)
    else ids.add(t.id)
    if (typeof t.name !== 'string' || !isValidTeamName(t.name)) errors.push(`${where}.name: invalid team name`)
    else if (names.has(t.name)) errors.push(`${where}.name: duplicate name ${t.name}`)
    else names.add(t.name)
    if (!optionalString(t.description)) errors.push(`${where}.description: must be a string`)
    if (!Array.isArray(t.agentIds) || !t.agentIds.every((x) => typeof x === 'string')) {
      errors.push(`${where}.agentIds: must be an array of ids`)
    } else {
      if (t.agentIds.length > max) errors.push(`${where}.agentIds: at most ${max} members (has ${t.agentIds.length})`)
      if (new Set(t.agentIds).size !== t.agentIds.length) errors.push(`${where}.agentIds: duplicate member`)
      for (const id of t.agentIds) {
        if (!knownAgentIds.has(id)) warnings.push(`${where}.agentIds: ${UNKNOWN_MEMBER} ${id}`)
        const other = memberOf.get(id)
        if (other !== undefined) errors.push(`${where}.agentIds: ${id} is already in team ${other}`)
        else memberOf.set(id, typeof t.name === 'string' ? t.name : `teams[${i}]`)
      }
      if (t.leadAgentId !== undefined && !t.agentIds.includes(t.leadAgentId)) {
        errors.push(`${where}.leadAgentId: the lead must be a member`)
      }
      if (t.roles !== undefined) {
        if (!t.roles || typeof t.roles !== 'object' || Array.isArray(t.roles)) errors.push(`${where}.roles: must be an object of member id to role`)
        else
          for (const [id, role] of Object.entries(t.roles)) {
            if (!t.agentIds.includes(id)) errors.push(`${where}.roles: ${id} is not a member`)
            const p = roleProblem(role)
            if (p) errors.push(`${where}.roles.${id}: ${p}`)
          }
      }
    }
    if (typeof t.createdAt !== 'string' || typeof t.updatedAt !== 'string') errors.push(`${where}: createdAt and updatedAt are required`)
  })
  return errors.length ? { ok: false, errors, warnings } : { ok: true, value: v as TeamsFile, errors, warnings }
}

function store() {
  return storeFor<TeamsFile>({
    file: getConfig().teamsFile,
    empty: () => ({ version: 1, teams: [] }),
    validate: validateTeamsFile,
    keyOrder: KEY_ORDER,
    backupsDir: getConfig().backupsDir,
  })
}

/** Unknown-member warnings are recomputed on every call, since agents.json changes independently. */
export function teamsHealth(): DefinitionsHealth {
  const { ok: healthy, errors, warnings } = store().health()
  const known = new Set(listAgents().map((a) => a.id))
  const live = listTeams().flatMap((t) => t.agentIds.filter((id) => !known.has(id)).map((id) => `team ${t.name}: ${UNKNOWN_MEMBER} ${id}`))
  return { ok: healthy, errors, warnings: [...warnings.filter((w) => !w.includes(UNKNOWN_MEMBER)), ...live] }
}

export function listTeams(): Team[] {
  return store().get().teams
}

function findTeam(teams: Team[], idOrName: string): Team | undefined {
  const field = isUuid(idOrName) ? 'id' : 'name'
  return teams.find((t) => t[field] === idOrName)
}

export function getTeam(idOrName: string): TeamWithMembers | undefined {
  const team = findTeam(listTeams(), idOrName)
  if (!team) return undefined
  const members: Agent[] = []
  const unknownMemberIds: string[] = []
  for (const id of team.agentIds) {
    const a = getAgent(id)
    if (a) members.push(a)
    else unknownMemberIds.push(id)
  }
  return { team, members, unknownMemberIds }
}

/** The agent's role label in its team, or undefined. */
export function roleForAgent(agentId: string): string | undefined {
  return teamForAgent(agentId)?.roles?.[agentId]
}

/** The agent's team, or undefined when it's unassigned (one team per agent). */
export function teamForAgent(agentId: string): Team | undefined {
  return listTeams().find((t) => t.agentIds.includes(agentId))
}

function teamFull(team: string): ServiceResult<never> {
  return serviceError('team_full', `Team '${team}' already has ${getConfig().maxTeamSize} members`, 409)
}

/** Run a mutation; the callback returns an error result to abort without writing. */
async function mutate<T>(fn: (draft: TeamsFile) => ServiceResult<T>): Promise<ServiceResult<T>> {
  class Abort extends Error {
    constructor(public result: ServiceResult<T>) {
      super('abort')
    }
  }
  let result: ServiceResult<T> | null = null
  try {
    await store().update((draft) => {
      const r = fn(draft)
      if (r.status >= 400) throw new Abort(r)
      result = r
    })
    return result!
  } catch (err) {
    if (err instanceof Abort) return err.result
    return storeErrorResult(err)
  }
}

/**
 * Make `ids` free to join `team`: agents in another team are refused (409
 * agent_in_other_team, listing every move) unless `move` is set, in which case
 * they leave their old team (and stop leading it) in this same write.
 */
function claimAgents(draft: TeamsFile, team: Team | null, ids: string[], move: boolean): ServiceResult<null> {
  const moves: { id: string; agent: string; fromTeam: string; from: Team }[] = []
  for (const id of ids) {
    const from = draft.teams.find((t) => t !== team && t.agentIds.includes(id))
    if (from) moves.push({ id, agent: getAgent(id)?.name ?? id, fromTeam: from.name, from })
  }
  if (!moves.length) return ok(null)
  if (!move) {
    const list = moves.map((m) => `${m.agent} (in ${m.fromTeam})`).join(', ')
    return serviceError('agent_in_other_team', `Already in another team: ${list}. An agent can be in one team; send move: true to move it.`, 409, {
      details: { moves: moves.map(({ agent, fromTeam }) => ({ agent, fromTeam })) },
    })
  }
  const now = nowIso()
  for (const { id, from } of moves) {
    from.agentIds = from.agentIds.filter((x) => x !== id)
    if (from.leadAgentId === id) delete from.leadAgentId
    pruneRoles(from)
    from.updatedAt = now
  }
  return ok(null)
}

/** Resolve agent ids or names to ids; returns an error result for the first unknown one. */
function resolveAgentIds(refs: string[]): string[] | ServiceResult<never> {
  const out: string[] = []
  for (const r of refs) {
    const a = typeof r === 'string' ? getAgent(r) : undefined
    if (!a) return notFound('Agent', String(r))
    if (!out.includes(a.id)) out.push(a.id)
  }
  return out
}

export async function createTeam(input: CreateTeamInput): Promise<ServiceResult<Team>> {
  if (!input || typeof input !== 'object' || !input.name) return missingField('name')
  if (!isValidTeamName(input.name)) {
    return invalidField('name', 'name must be 1-48 lowercase letters, digits or hyphens, starting with a letter or digit')
  }
  if (input.description != null && typeof input.description !== 'string') return invalidField('description', 'description must be a string')
  if (input.agentIds !== undefined && !Array.isArray(input.agentIds)) return invalidField('agentIds', 'agentIds must be an array')
  if (input.move !== undefined && typeof input.move !== 'boolean') return invalidField('move', 'move must be true or false')
  const ids = resolveAgentIds(input.agentIds ?? [])
  if (!Array.isArray(ids)) return ids
  if (ids.length > getConfig().maxTeamSize) return teamFull(input.name)
  const roles = input.roles === undefined ? {} : resolveRoles(input.roles)
  if ('status' in roles) return roles as ServiceResult<never>
  const outsider = Object.keys(roles).find((id) => !ids.includes(id))
  if (outsider) return invalidField('roles', `${getAgent(outsider)?.name ?? outsider} has a role but isn't a member`)
  let lead: string | undefined
  if (input.leadAgentId) {
    lead = getAgent(input.leadAgentId)?.id
    if (!lead || !ids.includes(lead)) return invalidField('leadAgentId', 'the lead must be a member of the team')
  }
  const now = nowIso()
  const team: Team = { id: crypto.randomUUID(), name: input.name, agentIds: ids, createdAt: now, updatedAt: now }
  if (input.description) team.description = input.description
  if (lead) team.leadAgentId = lead
  if (Object.keys(roles).length) team.roles = roles as Record<string, string>
  return mutate((draft) => {
    if (draft.teams.some((t) => t.name === team.name)) return nameTaken(team.name)
    const claimed = claimAgents(draft, null, team.agentIds, input.move === true)
    if (claimed.status >= 400) return claimed as ServiceResult<never>
    draft.teams.push(team)
    return ok(team, 201)
  })
}

/**
 * Change a team in one write: name, description, lead and, with
 * `agentIds`, the whole member list. Agents from other teams need `move: true`.
 * A lead that is no longer a member is cleared unless a new lead is given.
 */
export async function updateTeam(idOrName: string, patch: UpdateTeamInput): Promise<ServiceResult<Team>> {
  if (!patch || typeof patch !== 'object') return invalidField('body', 'expected an object')
  const unknown = Object.keys(patch).filter((k) => !['name', 'description', 'leadAgentId', 'agentIds', 'roles', 'move'].includes(k))
  if (unknown.length) return invalidField(unknown[0], `${unknown[0]} can't be changed here`)
  if (patch.name !== undefined && (typeof patch.name !== 'string' || !isValidTeamName(patch.name))) {
    return invalidField('name', 'invalid team name')
  }
  if (patch.description != null && typeof patch.description !== 'string') return invalidField('description', 'description must be a string')
  if (patch.move !== undefined && typeof patch.move !== 'boolean') return invalidField('move', 'move must be true or false')
  let memberIds: string[] | undefined
  if (patch.agentIds !== undefined) {
    if (!Array.isArray(patch.agentIds)) return invalidField('agentIds', 'agentIds must be an array')
    const ids = resolveAgentIds(patch.agentIds)
    if (!Array.isArray(ids)) return ids
    memberIds = ids
  }
  let roles: Record<string, string> | null | undefined
  if (patch.roles === null) roles = null
  else if (patch.roles !== undefined) {
    const r = resolveRoles(patch.roles)
    if ('status' in r) return r as ServiceResult<never>
    roles = r as Record<string, string>
  }
  let leadId: string | null | undefined = patch.leadAgentId
  if (typeof patch.leadAgentId === 'string') {
    leadId = getAgent(patch.leadAgentId)?.id
    if (!leadId) return notFound('Agent', patch.leadAgentId)
  }
  return mutate((draft) => {
    const t = findTeam(draft.teams, idOrName)
    if (!t) return notFound('Team', idOrName)
    if (patch.name !== undefined && draft.teams.some((x) => x.name === patch.name && x.id !== t.id)) return nameTaken(patch.name)
    const members = memberIds ?? t.agentIds
    if (members.length > getConfig().maxTeamSize) return teamFull(t.name)
    if (leadId && !members.includes(leadId)) return invalidField('leadAgentId', 'the lead must be a member of the team')
    const outsider = roles && Object.keys(roles).find((id) => !members.includes(id))
    if (outsider) return invalidField('roles', `${getAgent(outsider)?.name ?? outsider} has a role but isn't a member`)
    if (memberIds) {
      const claimed = claimAgents(draft, t, memberIds, patch.move === true)
      if (claimed.status >= 400) return claimed as ServiceResult<never>
      t.agentIds = memberIds
      if (leadId === undefined && t.leadAgentId && !memberIds.includes(t.leadAgentId)) delete t.leadAgentId
    }
    if (patch.name !== undefined) t.name = patch.name
    if (patch.description === null || patch.description === '') delete t.description
    else if (patch.description !== undefined) t.description = patch.description
    if (leadId === null) delete t.leadAgentId
    else if (leadId !== undefined) t.leadAgentId = leadId
    if (roles === null) delete t.roles
    else if (roles !== undefined) t.roles = { ...roles }
    pruneRoles(t)
    t.updatedAt = nowIso()
    return ok({ ...t })
  })
}

/** Delete a team definition. Its messages are untouched. */
export async function deleteTeam(idOrName: string): Promise<ServiceResult<{ deleted: string }>> {
  return mutate((draft) => {
    const t = findTeam(draft.teams, idOrName)
    if (!t) return notFound('Team', idOrName)
    draft.teams = draft.teams.filter((x) => x.id !== t.id)
    return ok({ deleted: t.id })
  })
}

export async function addMember(teamIdOrName: string, agentIdOrName: string, opts: { move?: boolean } = {}): Promise<ServiceResult<Team>> {
  const agent = typeof agentIdOrName === 'string' ? getAgent(agentIdOrName) : undefined
  if (!agent) return notFound('Agent', String(agentIdOrName))
  return mutate((draft) => {
    const t = findTeam(draft.teams, teamIdOrName)
    if (!t) return notFound('Team', teamIdOrName)
    if (t.agentIds.includes(agent.id)) return ok({ ...t })
    if (t.agentIds.length >= getConfig().maxTeamSize) return teamFull(t.name)
    const claimed = claimAgents(draft, t, [agent.id], opts.move === true)
    if (claimed.status >= 400) return claimed as ServiceResult<never>
    t.agentIds.push(agent.id)
    t.updatedAt = nowIso()
    return ok({ ...t })
  })
}

/** Remove a member (by agent id or name, or a dangling id). Removing the lead clears the lead. */
export async function removeMember(teamIdOrName: string, agentIdOrName: string): Promise<ServiceResult<Team>> {
  const agentId = getAgent(agentIdOrName)?.id ?? agentIdOrName
  return mutate((draft) => {
    const t = findTeam(draft.teams, teamIdOrName)
    if (!t) return notFound('Team', teamIdOrName)
    if (!t.agentIds.includes(agentId)) return notFound('Member', agentIdOrName)
    t.agentIds = t.agentIds.filter((x) => x !== agentId)
    if (t.leadAgentId === agentId) delete t.leadAgentId
    pruneRoles(t)
    t.updatedAt = nowIso()
    return ok({ ...t })
  })
}

/** Remove an agent from every team and clear it as lead, in one write. */
export async function removeAgentEverywhere(agentId: string): Promise<ServiceResult<{ teams: number }>> {
  // An invalid file can't be trusted to say "no team references this agent".
  if (!store().health().ok) return mutate(() => ok({ teams: 0 }))
  if (!listTeams().some((t) => t.agentIds.includes(agentId) || t.leadAgentId === agentId)) return ok({ teams: 0 })
  return mutate((draft) => {
    let n = 0
    for (const t of draft.teams) {
      if (!t.agentIds.includes(agentId) && t.leadAgentId !== agentId) continue
      t.agentIds = t.agentIds.filter((x) => x !== agentId)
      if (t.leadAgentId === agentId) delete t.leadAgentId
      pruneRoles(t)
      t.updatedAt = nowIso()
      n++
    }
    return ok({ teams: n })
  })
}
