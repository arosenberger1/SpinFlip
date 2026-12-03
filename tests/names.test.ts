import { describe, it, expect } from 'vitest'
import { isValidAgentName, isValidTeamName, isAgentNameSyntax, parseAddress, formatAddress } from '@lib/names'

describe('agent names', () => {
  it.each(['alice', 'a', '0', 'dev-2', 'a'.repeat(32)])('accepts %s', (n) => {
    expect(isValidAgentName(n)).toBe(true)
  })
  it.each(['', 'Alice', '-a', 'a_b', 'a.b', 'a b', 'a'.repeat(33), 'team:x', 'ä', 'a\n'])('rejects %j', (n) => {
    expect(isValidAgentName(n)).toBe(false)
  })
  it.each(['human', 'all', 'system', 'spinflip'])('rejects reserved %s (but it is valid syntax)', (n) => {
    expect(isValidAgentName(n)).toBe(false)
    expect(isAgentNameSyntax(n)).toBe(true)
  })
})

describe('team names', () => {
  it('allows up to 48 characters', () => {
    expect(isValidTeamName('t'.repeat(48))).toBe(true)
    expect(isValidTeamName('t'.repeat(49))).toBe(false)
  })
  it.each(['dev', 'night-shift', '1'])('accepts %s', (n) => expect(isValidTeamName(n)).toBe(true))
  it.each(['', 'Dev', '-x', 'a:b'])('rejects %j', (n) => expect(isValidTeamName(n)).toBe(false))
})

describe('parseAddress', () => {
  it('parses every address form', () => {
    expect(parseAddress('human')).toEqual({ kind: 'human' })
    expect(parseAddress('alice')).toEqual({ kind: 'agent', name: 'alice' })
    expect(parseAddress('team:dev')).toEqual({ kind: 'team', name: 'dev' })
    expect(parseAddress('  bob ')).toEqual({ kind: 'agent', name: 'bob' })
  })
  it.each(['', 'team:', 'team:Dev', 'Alice', 'system', 'all', 'human:x', 'a b'])('rejects %j', (a) => {
    expect(parseAddress(a)).toBeNull()
  })
  it('round-trips through formatAddress', () => {
    for (const a of ['human', 'alice', 'team:dev']) expect(formatAddress(parseAddress(a)!)).toBe(a)
  })
})
