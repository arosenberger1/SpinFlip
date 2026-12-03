import { describe, it, expect, beforeEach } from 'vitest'
import fs from 'fs'
import path from 'path'
import { send, inbox, getMessage, markRead, reply, teamLog, MAX_BODY_BYTES } from '@lib/messages'
import { createAgent, setAwakeCheckForTests } from '@lib/agents'
import { createTeam, removeMember } from '@lib/teams'
import { getConfig } from '@lib/config'
import { closeDb } from '@lib/db'
import { resetDefinitionStoresForTests } from '@lib/definitions'
import type { SendMessageResult } from '@shared/types'

beforeEach(async () => {
  closeDb()
  for (const f of [getConfig().dbPath, getConfig().agentsFile, getConfig().teamsFile]) fs.rmSync(f, { force: true })
  resetDefinitionStoresForTests()
  setAwakeCheckForTests(async () => false)
  const dir = fs.mkdtempSync(path.join(getConfig().home, 'w-'))
  for (const n of ['alice', 'bob', 'carol', 'dave']) await createAgent({ name: n, provider: 'claude', workingDirectory: dir })
  await createTeam({ name: 'dev', agentIds: ['alice', 'bob', 'carol'] })
})

const ids = (r: { data?: unknown }) => (r.data as SendMessageResult).ids
const msg = (over: Record<string, unknown> = {}) => ({ fromAddr: 'alice', to: 'bob', subject: 'hi', body: 'hello', ...over })

describe('send', () => {
  it('to an agent, to human, and to a team (fan-out excluding the sender)', () => {
    expect(ids(send(msg()))).toHaveLength(1)
    expect(inbox('bob').items.map((m) => m.from)).toEqual(['alice'])
    send(msg({ to: 'human' }))
    expect(inbox('human').items).toHaveLength(1)

    const r = send(msg({ to: 'team:dev', subject: 'standup' }))
    expect(r.status).toBe(201)
    const d = r.data as SendMessageResult
    expect(d.ids).toHaveLength(2)
    expect(d.broadcastId).toBeTruthy()
    expect(inbox('alice').items).toHaveLength(0)
    expect(inbox('carol').items[0]).toMatchObject({ from: 'alice', to: 'carol', viaTeam: 'dev', broadcastId: d.broadcastId })
    expect(inbox('dave').items).toHaveLength(0) // not a member
  })

  it('the operator can send to a team, reaching every member', () => {
    expect(ids(send(msg({ fromAddr: 'human', to: 'team:dev' })))).toHaveLength(3)
  })

  it('rejects unknown recipients and bad addresses', () => {
    expect(send(msg({ to: 'nobody' })).status).toBe(404)
    expect(send(msg({ to: 'team:nope' })).status).toBe(404)
    expect(send(msg({ to: 'Not Valid' })).status).toBe(400)
    expect(send(msg({ to: 42 })).status).toBe(400)
  })

  it('enforces the subject, body and priority limits', () => {
    expect(send(msg({ subject: '' })).status).toBe(400)
    expect(send(msg({ subject: 'x'.repeat(201) })).status).toBe(400)
    expect(send(msg({ subject: 'x'.repeat(200) })).status).toBe(201)
    expect(send(msg({ subject: 'a\nb' })).status).toBe(400)
    expect(send(msg({ body: 'x'.repeat(MAX_BODY_BYTES + 1) })).status).toBe(400)
    expect(send(msg({ body: 'x'.repeat(MAX_BODY_BYTES) })).status).toBe(201)
    expect(send(msg({ body: undefined })).status).toBe(400)
    expect(send(msg({ priority: 'huge' })).status).toBe(400)
    expect(send(msg({ inReplyTo: 'no-such-id' })).status).toBe(400)
  })
})

describe('reading', () => {
  it('only the sender, the recipient or the operator can read a message', () => {
    const [id] = ids(send(msg()))
    expect(getMessage(id, 'bob').data).toMatchObject({ body: 'hello' })
    expect(getMessage(id, 'alice').status).toBe(200)
    expect(getMessage(id, 'human').status).toBe(200)
    expect(getMessage(id, 'carol').status).toBe(404)
    expect(markRead(id, 'carol').status).toBe(404)
  })

  it('marks read only for the recipient; unread filter works', () => {
    const [id] = ids(send(msg()))
    markRead(id, 'alice') // the sender reading doesn't count
    expect(inbox('bob', { unreadOnly: true }).items).toHaveLength(1)
    markRead(id, 'human') // nor does the operator
    expect(inbox('bob', { unreadOnly: true }).items).toHaveLength(1)
    expect((markRead(id, 'bob').data as { readAt: string }).readAt).toBeTruthy()
    expect(inbox('bob', { unreadOnly: true }).items).toHaveLength(0)
    expect(inbox('bob').items).toHaveLength(1)
  })

  it('list results never include the body', () => {
    send(msg())
    send(msg({ to: 'team:dev' }))
    for (const m of [...inbox('bob').items, ...teamLog('dev')!.items]) expect(m).not.toHaveProperty('body')
    expect(JSON.stringify(inbox('bob'))).not.toContain('hello')
  })

  it('paginates the inbox', () => {
    for (let i = 0; i < 120; i++) send(msg({ subject: `m${i}` }))
    const p1 = inbox('bob')
    const p2 = inbox('bob', { cursor: p1.nextCursor })
    const p3 = inbox('bob', { cursor: p2.nextCursor })
    expect([p1, p2, p3].map((p) => p.items.length)).toEqual([50, 50, 20])
    expect(p3.nextCursor).toBeNull()
    expect(new Set([...p1.items, ...p2.items, ...p3.items].map((m) => m.id)).size).toBe(120)
  })
})

describe('reply', () => {
  it('threads to the original sender with one Re: prefix', () => {
    const [id] = ids(send(msg({ subject: 'plan' })))
    const r1 = reply(id, 'bob', 'ok')
    const [r1id] = ids(r1)
    expect(getMessage(r1id, 'alice').data).toMatchObject({ from: 'bob', to: 'alice', subject: 'Re: plan', inReplyTo: id })
    const [r2id] = ids(reply(r1id, 'alice', 'thanks'))
    expect(getMessage(r2id, 'bob').data).toMatchObject({ to: 'bob', subject: 'Re: plan' })
    expect(reply(id, 'carol', 'x').status).toBe(404)
  })

  it('a reply to a team message goes to the sender only', () => {
    const [toBob] = ids(send(msg({ to: 'team:dev' })))
    const [r] = ids(reply(toBob, 'bob', 'ack'))
    expect(getMessage(r, 'alice').data).toMatchObject({ to: 'alice', viaTeam: null })
  })
})

describe('teamLog', () => {
  it('has team broadcasts and messages between current members only', () => {
    send(msg({ to: 'team:dev', subject: 'broadcast' }))
    send(msg({ to: 'bob', subject: 'member-to-member' }))
    send(msg({ to: 'dave', subject: 'to-outsider' }))
    send(msg({ fromAddr: 'human', to: 'bob', subject: 'from-human' }))
    const subjects = () =>
      teamLog('dev')!
        .items.map((m) => m.subject)
        .sort()
    expect(subjects()).toEqual(['broadcast', 'broadcast', 'member-to-member'])
    expect(teamLog('nope')).toBeNull()
  })

  it('works for a team with no members', async () => {
    await removeMember('dev', 'alice')
    await removeMember('dev', 'bob')
    await removeMember('dev', 'carol')
    expect(teamLog('dev')!.items).toEqual([])
  })
})
