/**
 * Message store and router.
 *
 * The sender is ALWAYS passed in by the caller, from the authenticated
 * principal; nothing here reads a `from` out of a request.
 * Lists never include bodies and are paginated.
 */
import crypto from 'crypto'
import type { Message, MessagePage, MessagePriority, MessageSummary, SendMessageInput, SendMessageResult } from '@shared/types'
import { getDb, nowIso, paginate, transaction } from '@lib/db'
import { HUMAN_ADDRESS, parseAddress } from '@lib/names'
import { getAgent } from '@lib/agents'
import { getTeam } from '@lib/teams'
import { invalidField, notFound, ok, type ServiceResult } from '@lib/service-errors'

export const MAX_SUBJECT_CHARS = 200
export const MAX_BODY_BYTES = 64 * 1024
const PRIORITIES: MessagePriority[] = ['low', 'normal', 'high', 'urgent']

const SUMMARY_COLUMNS = 'id, from_addr, to_addr, via_team, broadcast_id, subject, priority, in_reply_to, created_at, read_at'

type Row = {
  id: string
  from_addr: string
  to_addr: string
  via_team: string | null
  broadcast_id: string | null
  subject: string
  body?: string
  priority: MessagePriority
  in_reply_to: string | null
  created_at: string
  read_at: string | null
}

function toSummary(r: Row): MessageSummary {
  return {
    id: r.id,
    from: r.from_addr,
    to: r.to_addr,
    viaTeam: r.via_team,
    broadcastId: r.broadcast_id,
    subject: r.subject,
    priority: r.priority,
    inReplyTo: r.in_reply_to,
    createdAt: r.created_at,
    readAt: r.read_at,
  }
}

function toMessage(r: Row): Message {
  return { ...toSummary(r), body: r.body ?? '' }
}

export interface SendArgs extends SendMessageInput {
  /** The authenticated sender's address. Never from the request body. */
  fromAddr: string
}

/** One stored copy per recipient (the caller notifies them). */
export interface StoredMessage {
  id: string
  to: string
}

export function send(args: SendArgs): ServiceResult<SendMessageResult & { stored: StoredMessage[] }> {
  const { fromAddr, to, subject, body } = args
  if (typeof subject !== 'string' || !subject.trim()) return invalidField('subject', 'subject is required')
  if (subject.length > MAX_SUBJECT_CHARS) return invalidField('subject', `subject is at most ${MAX_SUBJECT_CHARS} characters`)
  if (/[\r\n]/.test(subject)) return invalidField('subject', 'subject may not contain line breaks')
  if (typeof body !== 'string') return invalidField('body', 'body is required')
  if (Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) return invalidField('body', `body is at most ${MAX_BODY_BYTES} bytes`)
  const priority = args.priority ?? 'normal'
  if (!PRIORITIES.includes(priority)) return invalidField('priority', `priority must be one of ${PRIORITIES.join(', ')}`)
  if (args.inReplyTo !== undefined && (typeof args.inReplyTo !== 'string' || !getRow(args.inReplyTo))) {
    return invalidField('inReplyTo', 'inReplyTo must be an existing message id')
  }

  const addr = typeof to === 'string' ? parseAddress(to) : null
  if (!addr) return invalidField('to', 'to must be human, an agent name, or team:<name>')

  let recipients: string[]
  let viaTeam: string | null = null
  let broadcastId: string | null = null
  if (addr.kind === 'human') {
    recipients = [HUMAN_ADDRESS]
  } else if (addr.kind === 'agent') {
    const a = getAgent(addr.name)
    if (!a) return notFound('Agent', addr.name)
    recipients = [a.name]
  } else {
    const t = getTeam(addr.name)
    if (!t) return notFound('Team', addr.name)
    viaTeam = t.team.name
    broadcastId = crypto.randomUUID()
    recipients = t.members.map((m) => m.name).filter((n) => n !== fromAddr)
  }

  const now = nowIso()
  const stored: StoredMessage[] = recipients.map((r) => ({ id: crypto.randomUUID(), to: r }))
  const insert = getDb().prepare(
    `INSERT INTO messages (id, from_addr, to_addr, via_team, broadcast_id, subject, body, priority, in_reply_to, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  transaction(getDb(), () => {
    for (const m of stored) {
      insert.run(m.id, fromAddr, m.to, viaTeam, broadcastId, subject, body, priority, args.inReplyTo ?? null, now)
    }
  })
  const result: SendMessageResult & { stored: StoredMessage[] } = { ids: stored.map((m) => m.id), stored }
  if (broadcastId) result.broadcastId = broadcastId
  return ok(result, 201)
}

function getRow(id: string): Row | undefined {
  return getDb().prepare('SELECT * FROM messages WHERE id = ?').get(id) as Row | undefined
}

function canView(r: Row, viewer: string): boolean {
  return viewer === HUMAN_ADDRESS || r.from_addr === viewer || r.to_addr === viewer
}

/** A viewer's inbox, newest first, without bodies. */
export function inbox(addr: string, opts: { unreadOnly?: boolean; limit?: number; cursor?: string | null } = {}): MessagePage {
  const page = paginate<Row>(getDb(), {
    table: 'messages',
    columns: SUMMARY_COLUMNS,
    where: opts.unreadOnly ? 'to_addr = ? AND read_at IS NULL' : 'to_addr = ?',
    params: [addr],
    timeCol: 'created_at',
    idCol: 'id',
    limit: opts.limit,
    cursor: opts.cursor,
  })
  return { items: page.items.map(toSummary), nextCursor: page.nextCursor }
}

/** How many unread messages `addr` has (uses the messages_inbox index). */
export function unreadCount(addr: string): number {
  return (getDb().prepare('SELECT COUNT(*) AS n FROM messages WHERE to_addr = ? AND read_at IS NULL').get(addr) as { n: number }).n
}

/** One message with its body. 404 unless the viewer sent or received it (the operator may read any). */
export function getMessage(id: string, viewer: string): ServiceResult<Message> {
  const r = typeof id === 'string' ? getRow(id) : undefined
  if (!r || !canView(r, viewer)) return notFound('Message', id)
  return ok(toMessage(r))
}

/** Mark read. Only the recipient's own reading counts. */
export function markRead(id: string, viewer: string): ServiceResult<Message> {
  const r = getRow(id)
  if (!r || !canView(r, viewer)) return notFound('Message', id)
  if (r.to_addr === viewer && !r.read_at) {
    r.read_at = nowIso()
    getDb().prepare('UPDATE messages SET read_at = ? WHERE id = ? AND read_at IS NULL').run(r.read_at, id)
  }
  return ok(toMessage(r))
}

/**
 * Reply to a message: to its sender (or, when the viewer IS the sender, to its
 * recipient), threaded with in_reply_to and a single `Re: ` prefix.
 */
export function reply(id: string, viewer: string, body: string): ServiceResult<SendMessageResult & { stored: StoredMessage[] }> {
  const r = getRow(id)
  if (!r || !canView(r, viewer)) return notFound('Message', id)
  const to = r.from_addr === viewer ? r.to_addr : r.from_addr
  const subject = /^re: /i.test(r.subject) ? r.subject : `Re: ${r.subject}`.slice(0, MAX_SUBJECT_CHARS)
  return send({ fromAddr: viewer, to, subject, body, inReplyTo: r.id })
}

/**
 * A team's message log, newest first, without bodies: messages sent to the
 * team, or between two CURRENT members.
 */
export function teamLog(teamIdOrName: string, opts: { limit?: number; cursor?: string | null } = {}): MessagePage | null {
  const t = getTeam(teamIdOrName)
  if (!t) return null
  const members = t.members.map((m) => m.name)
  // The unary `+` stops SQLite from answering this OR with two index lookups plus
  // a sort of every match; it walks messages_time newest-first and stops after a page.
  let where = '+via_team = ?'
  const params: unknown[] = [t.team.name]
  if (members.length) {
    const ph = members.map(() => '?').join(', ')
    where += ` OR (+via_team IS NULL AND +from_addr IN (${ph}) AND +to_addr IN (${ph}))`
    params.push(...members, ...members)
  }
  const page = paginate<Row>(getDb(), {
    table: 'messages',
    columns: SUMMARY_COLUMNS,
    where,
    params,
    timeCol: 'created_at',
    idCol: 'id',
    limit: opts.limit,
    cursor: opts.cursor,
  })
  return { items: page.items.map(toSummary), nextCursor: page.nextCursor }
}
