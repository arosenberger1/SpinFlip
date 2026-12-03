/**
 * Agent session tokens.
 *
 * A token is 256 random bits, handed to the agent CLI only through the tmux
 * launch environment. The server keeps sha256(token) → record in memory
 * (lib/state.ts), so the plaintext exists only in the agent's process and is
 * never stored, logged or returned by anything except issueToken().
 * Lookups are by hash, so no plaintext comparison (and no timing leak) occurs.
 */
import crypto from 'crypto'
import { tokens, type TokenRecord } from '@lib/state'

export interface TokenIdentity {
  agentId: string
  sessionId: string
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex')
}

/**
 * Create a fresh token for `agentId`, revoking any token it already had.
 * Returns the plaintext: the caller must pass it straight into the launch
 * environment and drop it.
 */
export function issueToken(agentId: string, sessionId: string): string {
  revokeAgent(agentId)
  const token = crypto.randomBytes(32).toString('base64url')
  const record: TokenRecord = { agentId, sessionId, issuedAt: Date.now() }
  tokens.set(hashToken(token), record)
  return token
}

/** The identity a token belongs to, or null if it is unknown or revoked. */
export function resolveToken(token: string | null | undefined): TokenIdentity | null {
  if (!token) return null
  const record = tokens.get(hashToken(token))
  return record ? { agentId: record.agentId, sessionId: record.sessionId } : null
}

/** Revoke every token held by `agentId` (hibernate, session exit). */
export function revokeAgent(agentId: string): void {
  for (const [hash, record] of tokens) {
    if (record.agentId === agentId) tokens.delete(hash)
  }
}

export function revokeAll(): void {
  tokens.clear()
}

/** The session id of the agent's live token, or null when it has none. */
export function currentSessionId(agentId: string): string | null {
  for (const record of tokens.values()) if (record.agentId === agentId) return record.sessionId
  return null
}

/** Whether `agentId` currently holds a valid token (for status, never the token itself). */
export function hasToken(agentId: string): boolean {
  for (const record of tokens.values()) if (record.agentId === agentId) return true
  return false
}
