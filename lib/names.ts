/**
 * Naming rules for agents and teams, and message addresses.
 * The agent name rule lives in `shared/names.ts`, so the browser checks it too.
 */

import { isValidAgentName } from '@shared/names'

export { AGENT_NAME_RE, RESERVED_AGENT_NAMES, isAgentNameSyntax, isValidAgentName } from '@shared/names'

export const TEAM_NAME_RE = /^[a-z0-9][a-z0-9-]{0,47}$/

export const HUMAN_ADDRESS = 'human'
export const TEAM_ADDRESS_PREFIX = 'team:'

export function isValidTeamName(name: string): boolean {
  return TEAM_NAME_RE.test(name)
}

export type Address = { kind: 'human' } | { kind: 'agent'; name: string } | { kind: 'team'; name: string }

/**
 * Parse `human`, `<agent-name>` or `team:<team-name>`. Returns null for anything
 * else. Whether the agent or team exists is checked by the caller.
 */
export function parseAddress(raw: string): Address | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  if (s === HUMAN_ADDRESS) return { kind: 'human' }
  if (s.startsWith(TEAM_ADDRESS_PREFIX)) {
    const name = s.slice(TEAM_ADDRESS_PREFIX.length)
    return isValidTeamName(name) ? { kind: 'team', name } : null
  }
  return isValidAgentName(s) ? { kind: 'agent', name: s } : null
}

export function formatAddress(a: Address): string {
  if (a.kind === 'human') return HUMAN_ADDRESS
  if (a.kind === 'team') return `${TEAM_ADDRESS_PREFIX}${a.name}`
  return a.name
}
