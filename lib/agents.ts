/**
 * Agents repository: $SPINFLIP_HOME/agents.json.
 * Definitions only. Status lives in memory and team membership in
 * teams.json (lib/teams.ts).
 */
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import type { Agent, CreateAgentInput, ProviderId, UpdateAgentInput, DefinitionsHealth } from '@shared/types'
import { getConfig } from '@lib/config'
import { nowIso } from '@lib/db'
import { isValidAgentName, isAgentNameSyntax } from '@lib/names'
import { sanitizeModelName } from '@lib/sanitize-model-name'
import { getRuntime } from '@lib/agent-runtime'
import { invalidField, invalidState, missingField, nameTaken, notFound, ok, type ServiceResult } from '@lib/service-errors'
import type { ValidationResult } from '@lib/json-store'
import { isUuid, optionalString, storeErrorResult, storeFor } from '@lib/definitions'
import { removeAgentEverywhere } from '@lib/teams'
import { removeSchedulesForAgent } from '@lib/schedules'
import { revokeAgent } from '@lib/tokens'
import { getProvider, listProviders } from '@lib/providers'
import { thresholdProblem } from '@lib/settings'
import { deleteMemory } from '@lib/memory'
import { attention, sessionEnded } from '@lib/state'

export interface AgentsFile {
  version: 1
  agents: Agent[]
}

const KEY_ORDER = [
  'version',
  'agents',
  'id',
  'name',
  'label',
  'provider',
  'model',
  'permissionMode',
  'cliArgs',
  'workingDirectory',
  'startPrompt',
  'avatarFile',
  'memory',
  'contextThreshold',
  'enabled',
  'thresholdPct',
  'action',
  'createdAt',
  'updatedAt',
]

export function knownProviders(): ProviderId[] {
  return listProviders().map((p) => p.id)
}

/** Extra CLI flags: no shell metacharacters (they are typed into a shell at wake). */
const CLI_ARGS_FORBIDDEN = /[;&|`\n\r]|\$\(/
export function isSafeCliArgs(s: string): boolean {
  return !CLI_ARGS_FORBIDDEN.test(s)
}

export function validateAgentsFile(raw: unknown): ValidationResult<AgentsFile> {
  const errors: string[] = []
  const warnings: string[] = []
  const v = raw as Partial<AgentsFile> | null
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, errors: ['must be an object'], warnings }
  if (v.version !== 1) errors.push('version must be 1')
  if (!Array.isArray(v.agents)) return { ok: false, errors: [...errors, 'agents must be an array'], warnings }

  const providers = knownProviders()
  const ids = new Set<string>()
  const names = new Set<string>()
  v.agents.forEach((a, i) => {
    const where = `agents[${i}]${a && typeof a === 'object' && typeof a.name === 'string' ? ` (${a.name})` : ''}`
    if (!a || typeof a !== 'object') {
      errors.push(`${where}: must be an object`)
      return
    }
    if (!isUuid(a.id)) errors.push(`${where}.id: must be a uuid`)
    else if (ids.has(a.id)) errors.push(`${where}.id: duplicate id ${a.id}`)
    else ids.add(a.id)
    if (typeof a.name !== 'string' || !isValidAgentName(a.name)) errors.push(`${where}.name: invalid agent name`)
    else if (names.has(a.name)) errors.push(`${where}.name: duplicate name ${a.name}`)
    else names.add(a.name)
    if (!providers.includes(a.provider)) errors.push(`${where}.provider: unknown provider ${String(a.provider)}`)
    if (typeof a.workingDirectory !== 'string' || !path.isAbsolute(a.workingDirectory)) {
      errors.push(`${where}.workingDirectory: must be an absolute path`)
    } else if (!fs.existsSync(a.workingDirectory)) {
      warnings.push(`${where}.workingDirectory: ${a.workingDirectory} does not exist`)
    }
    for (const f of ['label', 'model', 'permissionMode', 'cliArgs', 'startPrompt', 'avatarFile'] as const) {
      if (!optionalString(a[f])) errors.push(`${where}.${f}: must be a string`)
    }
    if (a.memory !== undefined && typeof a.memory !== 'boolean') errors.push(`${where}.memory: must be true or false`)
    if (a.contextThreshold !== undefined) {
      const p = thresholdProblem(a.contextThreshold)
      if (p) errors.push(`${where}.contextThreshold: ${p}`)
    }
    if (typeof a.createdAt !== 'string' || typeof a.updatedAt !== 'string') errors.push(`${where}: createdAt and updatedAt are required`)
  })
  return errors.length ? { ok: false, errors, warnings } : { ok: true, value: v as AgentsFile, errors, warnings }
}

function store() {
  return storeFor<AgentsFile>({
    file: getConfig().agentsFile,
    empty: () => ({ version: 1, agents: [] }),
    validate: validateAgentsFile,
    keyOrder: KEY_ORDER,
    backupsDir: getConfig().backupsDir,
  })
}

export function agentsHealth(): DefinitionsHealth {
  const { ok: healthy, errors, warnings } = store().health()
  return { ok: healthy, errors, warnings }
}

export function listAgents(): Agent[] {
  return store().get().agents
}

/** Look up by id (uuid) or by name. */
export function getAgent(idOrName: string): Agent | undefined {
  const field = isUuid(idOrName) ? 'id' : 'name'
  return listAgents().find((a) => a[field] === idOrName)
}

/** Whether the agent's tmux session is running. Replaceable in tests. */
let isAwake: (name: string) => Promise<boolean> = (name) => getRuntime().sessionExists(name)
export function setAwakeCheckForTests(fn: ((name: string) => Promise<boolean>) | null): void {
  isAwake = fn ?? ((name) => getRuntime().sessionExists(name))
}

/** Field checks shared by create and update. Returns an error result or null. */
function checkFields(input: Partial<CreateAgentInput>, currentProvider?: ProviderId): ServiceResult<never> | null {
  if (input.name !== undefined && !isValidAgentName(input.name)) {
    return invalidField(
      'name',
      isAgentNameSyntax(input.name)
        ? `'${input.name}' is a reserved name`
        : 'name must be 1-32 lowercase letters, digits or hyphens, starting with a letter or digit',
    )
  }
  if (input.provider !== undefined && !knownProviders().includes(input.provider)) {
    return invalidField('provider', `provider must be one of ${knownProviders().join(', ')}`)
  }
  const provider = input.provider ?? currentProvider
  if (input.workingDirectory !== undefined) {
    if (typeof input.workingDirectory !== 'string' || !path.isAbsolute(input.workingDirectory)) {
      return invalidField('workingDirectory', 'workingDirectory must be an absolute path')
    }
    let isDir = false
    try {
      isDir = fs.statSync(input.workingDirectory).isDirectory()
    } catch {
      // missing
    }
    if (!isDir) return invalidField('workingDirectory', `${input.workingDirectory} is not an existing directory`)
  }
  if (input.cliArgs != null) {
    if (typeof input.cliArgs !== 'string' || !isSafeCliArgs(input.cliArgs)) {
      return invalidField('cliArgs', 'cliArgs may not contain ; & | ` $( or newlines')
    }
  }
  if (input.model != null) {
    if (typeof input.model !== 'string' || !input.model || sanitizeModelName(input.model) !== input.model) {
      return invalidField('model', 'model may contain only letters, digits, dot, underscore and hyphen')
    }
  }
  if (input.permissionMode != null) {
    const allowed = provider ? getProvider(provider).permissionModes : []
    if (typeof input.permissionMode !== 'string' || !allowed.includes(input.permissionMode)) {
      return invalidField('permissionMode', allowed.length ? `permissionMode must be one of ${allowed.join(', ')}` : 'this provider has no permission modes')
    }
  }
  for (const f of ['label', 'startPrompt'] as const) {
    if (input[f] != null && typeof input[f] !== 'string') return invalidField(f, `${f} must be a string`)
  }
  return contextFieldsProblem(input)
}

/** Checks for the optional memory and threshold fields of an agent. */
function contextFieldsProblem(input: { memory?: unknown; contextThreshold?: unknown }): ServiceResult<never> | null {
  if (input.memory != null && typeof input.memory !== 'boolean') return invalidField('memory', 'memory must be true or false')
  if (input.contextThreshold != null) {
    const p = thresholdProblem(input.contextThreshold)
    if (p) return invalidField('contextThreshold', `contextThreshold: ${p}`)
  }
  return null
}

/** Memory and threshold fields: set, or cleared with null (back to the global setting). */
const CONTEXT_FIELDS = ['memory', 'contextThreshold'] as const

const OPTIONAL_FIELDS = ['label', 'model', 'permissionMode', 'cliArgs', 'startPrompt'] as const

export async function createAgent(input: CreateAgentInput): Promise<ServiceResult<Agent>> {
  if (!input || typeof input !== 'object') return missingField('name')
  for (const f of ['name', 'provider', 'workingDirectory'] as const) {
    if (!input[f]) return missingField(f)
  }
  const bad = checkFields(input)
  if (bad) return bad
  const now = nowIso()
  const agent: Agent = {
    id: crypto.randomUUID(),
    name: input.name,
    provider: input.provider,
    workingDirectory: input.workingDirectory,
    createdAt: now,
    updatedAt: now,
  }
  for (const f of OPTIONAL_FIELDS) if (input[f]) agent[f] = input[f]
  if (input.memory != null) agent.memory = input.memory
  if (input.contextThreshold != null) agent.contextThreshold = input.contextThreshold
  try {
    let taken = false
    await store().update((draft) => {
      if (draft.agents.some((a) => a.name === agent.name)) {
        taken = true
        return
      }
      draft.agents.push(agent)
    })
    if (taken) return nameTaken(agent.name)
    return ok(agent, 201)
  } catch (err) {
    return storeErrorResult(err)
  }
}

export async function updateAgent(idOrName: string, patch: UpdateAgentInput): Promise<ServiceResult<Agent>> {
  const current = getAgent(idOrName)
  if (!current) return notFound('Agent', idOrName)
  if (!patch || typeof patch !== 'object') return invalidField('body', 'expected an object')
  const allowed = new Set(['name', 'provider', 'workingDirectory', ...OPTIONAL_FIELDS, ...CONTEXT_FIELDS])
  const unknown = Object.keys(patch).filter((k) => !allowed.has(k))
  if (unknown.length) return invalidField(unknown[0], `${unknown[0]} can't be changed`)
  if (patch.name === null || patch.provider === null || patch.workingDirectory === null) {
    return invalidField('body', "name, provider and workingDirectory can't be cleared")
  }
  // Switching provider drops a permission mode the new provider doesn't have.
  if (
    patch.provider !== undefined &&
    patch.permissionMode === undefined &&
    current.permissionMode &&
    !getProvider(patch.provider).permissionModes.includes(current.permissionMode)
  ) {
    patch = { ...patch, permissionMode: null }
  }
  const bad = checkFields(patch as Partial<CreateAgentInput>, current.provider)
  if (bad) return bad
  if (patch.name !== undefined && patch.name !== current.name && (await isAwake(current.name))) {
    return invalidState(`Hibernate ${current.name} before renaming it`)
  }
  try {
    let result: ServiceResult<Agent> | null = null
    await store().update((draft) => {
      const a = draft.agents.find((x) => x.id === current.id)
      if (!a) {
        result = notFound('Agent', idOrName)
        return
      }
      if (patch.name !== undefined && draft.agents.some((x) => x.name === patch.name && x.id !== a.id)) {
        result = nameTaken(patch.name)
        return
      }
      if (patch.name !== undefined) a.name = patch.name
      if (patch.provider !== undefined) a.provider = patch.provider
      if (patch.workingDirectory !== undefined) a.workingDirectory = patch.workingDirectory
      for (const f of OPTIONAL_FIELDS) {
        const v = patch[f]
        if (v === null || v === '') delete a[f]
        else if (v !== undefined) a[f] = v
      }
      if (patch.memory === null) delete a.memory
      else if (patch.memory !== undefined) a.memory = patch.memory
      if (patch.contextThreshold === null) delete a.contextThreshold
      else if (patch.contextThreshold !== undefined) a.contextThreshold = patch.contextThreshold
      a.updatedAt = nowIso()
      result = ok({ ...a })
    })
    return result!
  } catch (err) {
    return storeErrorResult(err)
  }
}

/** Set or clear the stored avatar file name. */
export async function setAgentAvatarFile(id: string, avatarFile: string | null): Promise<ServiceResult<Agent>> {
  try {
    let found: Agent | null = null
    await store().update((draft) => {
      const a = draft.agents.find((x) => x.id === id)
      if (!a) return
      if (avatarFile) a.avatarFile = avatarFile
      else delete a.avatarFile
      a.updatedAt = nowIso()
      found = { ...a }
    })
    return found ? ok(found) : notFound('Agent', id)
  } catch (err) {
    return storeErrorResult(err)
  }
}

/**
 * Delete an agent: remove it from every team (clearing it as lead),
 * delete its scheduled tasks, then remove it from agents.json, then
 * delete its avatar. Messages and audit rows stay. The result says how many
 * scheduled tasks went with it.
 * An awake agent can't be deleted.
 * If teams.json or schedules.json is invalid the delete is refused (409), so no dangling ids are written.
 */
export async function deleteAgent(idOrName: string): Promise<ServiceResult<{ deleted: string; schedules: number; checkpoints: number }>> {
  const agent = getAgent(idOrName)
  if (!agent) return notFound('Agent', idOrName)
  if (await isAwake(agent.name)) return invalidState(`Hibernate ${agent.name} before deleting it`)
  let schedules: number
  try {
    const teams = await removeAgentEverywhere(agent.id)
    if (teams.status >= 400) return teams as ServiceResult<never>
    const tasks = await removeSchedulesForAgent(agent.id)
    if (tasks.status >= 400) return tasks as ServiceResult<never>
    schedules = (tasks.data as { schedules: number }).schedules
    await store().update((draft) => {
      draft.agents = draft.agents.filter((a) => a.id !== agent.id)
    })
  } catch (err) {
    return storeErrorResult(err)
  }
  revokeAgent(agent.id)
  sessionEnded(agent.id, 'the agent was deleted')
  attention.delete(agent.id)
  if (agent.avatarFile) {
    fs.rmSync(path.join(getConfig().avatarsDir, path.basename(agent.avatarFile)), { force: true })
  }
  const checkpoints = deleteMemory(agent.id)
  return ok({ deleted: agent.id, schedules, checkpoints })
}
