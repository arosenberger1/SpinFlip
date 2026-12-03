import { describe, it, expect } from 'vitest'
import * as state from '@lib/state'

describe('state', () => {
  it('is shared by every importer (one module instance)', async () => {
    const again = await import('@lib/state')
    expect(again.tokens).toBe(state.tokens)
    expect(again.status).toBe(state.status)
  })

  it('resetStateForTests clears every map', () => {
    state.tokens.set('h', { agentId: 'a', sessionId: 's', issuedAt: 1 })
    state.status.set('a', 'online')
    state.sessionActivity.set('alice', 1)
    state.agentLocks.set('a', Promise.resolve())
    state.resetStateForTests()
    expect(state.tokens.size + state.status.size + state.sessionActivity.size + state.agentLocks.size).toBe(0)
  })
})
