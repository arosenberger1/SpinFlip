import { describe, it, expect, beforeEach } from 'vitest'
import { issueToken, resolveToken, revokeAgent, revokeAll, hasToken, hashToken } from '@lib/tokens'
import { tokens, resetStateForTests } from '@lib/state'

beforeEach(() => resetStateForTests())

describe('token store', () => {
  it('issues a 256-bit token that resolves to its agent and session', () => {
    const t = issueToken('agent-1', 'sess-1')
    expect(Buffer.from(t, 'base64url')).toHaveLength(32)
    expect(resolveToken(t)).toEqual({ agentId: 'agent-1', sessionId: 'sess-1' })
    expect(hasToken('agent-1')).toBe(true)
  })

  it('resolves unknown, empty and missing tokens to null', () => {
    issueToken('agent-1', 'sess-1')
    expect(resolveToken('nope')).toBeNull()
    expect(resolveToken('')).toBeNull()
    expect(resolveToken(undefined)).toBeNull()
  })

  it('revokes the old token when an agent is re-issued one', () => {
    const old = issueToken('agent-1', 'sess-1')
    const fresh = issueToken('agent-1', 'sess-2')
    expect(resolveToken(old)).toBeNull()
    expect(resolveToken(fresh)).toEqual({ agentId: 'agent-1', sessionId: 'sess-2' })
    expect(tokens.size).toBe(1)
  })

  it('revokeAgent removes only that agent; revokeAll removes everything', () => {
    const a = issueToken('a', 's1')
    const b = issueToken('b', 's2')
    revokeAgent('a')
    expect(resolveToken(a)).toBeNull()
    expect(resolveToken(b)).not.toBeNull()
    expect(hasToken('a')).toBe(false)
    revokeAll()
    expect(resolveToken(b)).toBeNull()
  })

  it('keys the map by hash, never by the plaintext token', () => {
    const t = issueToken('a', 's1')
    expect(tokens.has(t)).toBe(false)
    expect([...tokens.keys()]).toEqual([hashToken(t)])
    for (const [k, v] of tokens) {
      expect(k).not.toContain(t)
      expect(JSON.stringify(v)).not.toContain(t)
    }
  })
})
