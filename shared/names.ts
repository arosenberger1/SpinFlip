/**
 * The agent name rule, shared by the server and the browser.
 *
 * An agent's name is also its tmux session name and its message address, so it
 * is deliberately strict: lowercase letters, digits and hyphens.
 */

export const AGENT_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/

/** Names an agent can't take, because they mean something else as an address. */
export const RESERVED_AGENT_NAMES: ReadonlySet<string> = new Set(['human', 'all', 'system', 'spinflip'])

/** Syntax only: matches the pattern (reserved names included). */
export function isAgentNameSyntax(name: string): boolean {
  return AGENT_NAME_RE.test(name)
}

/** A name a new agent may be given. */
export function isValidAgentName(name: string): boolean {
  return AGENT_NAME_RE.test(name) && !RESERVED_AGENT_NAMES.has(name)
}
