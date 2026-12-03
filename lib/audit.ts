/**
 * Audit log: what happened, from the server's point of
 * view. Rows live in the SQLite `audit` table. `detail` is JSON and never holds
 * tokens, keys, cookies or message bodies: it is scrubbed before it's written.
 */
import { getDb, nowIso, paginate, type Page } from '@lib/db'
import { getTeam } from '@lib/teams'

export type AuditAction =
  | 'send'
  | 'wake'
  | 'hibernate'
  | 'restart'
  | 'login'
  | 'auth_fail'
  | 'schedule'
  // Memory and context thresholds
  | 'checkpoint_saved'
  | 'checkpoint_rejected'
  | 'checkpoint_failed'
  | 'checkpoint_cancelled'
  | 'threshold_action'

export type AuditRow = {
  id: number
  ts: string
  actor: string
  session_id: string | null
  action: AuditAction
  target: string | null
  message_id: string | null
  detail: string | null
}

export interface AuditOptions {
  sessionId?: string
  target?: string
  messageId?: string
  detail?: Record<string, unknown>
}

const SECRET_KEY_RE = /token|key|secret|cookie|authorization|password/i
const BODY_KEYS = new Set(['body', 'message', 'text', 'prompt'])

/** Drop any key that could carry a secret or a message body, at every depth. */
export function scrubDetail(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrubDetail)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k) || BODY_KEYS.has(k.toLowerCase())) continue
      out[k] = scrubDetail(v)
    }
    return out
  }
  return value
}

export function audit(action: AuditAction, actor: string, opts: AuditOptions = {}): void {
  getDb()
    .prepare(`INSERT INTO audit (ts, actor, session_id, action, target, message_id, detail) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(
      nowIso(),
      actor,
      opts.sessionId ?? null,
      action,
      opts.target ?? null,
      opts.messageId ?? null,
      opts.detail ? JSON.stringify(scrubDetail(opts.detail)) : null,
    )
}

/**
 * Audit rows for a team, newest first: rows whose actor or target is a member
 * (by name), the team itself (`team:<name>`), or `human`.
 */
export function auditForTeam(teamIdOrName: string, opts: { limit?: number; cursor?: string | null } = {}): Page<AuditRow> | null {
  const t = getTeam(teamIdOrName)
  if (!t) return null
  const parties = ['human', `team:${t.team.name}`, ...t.members.map((m) => m.name)]
  const ph = parties.map(() => '?').join(', ')
  return paginate<AuditRow>(getDb(), {
    table: 'audit',
    columns: 'id, ts, actor, session_id, action, target, message_id, detail',
    // `+` keeps SQLite on audit_ts (newest first, stop after a page) instead of
    // two index lookups plus a sort of every matching row.
    where: `+actor IN (${ph}) OR +target IN (${ph})`,
    params: [...parties, ...parties],
    timeCol: 'ts',
    idCol: 'id',
    limit: opts.limit,
    cursor: opts.cursor,
  })
}

const lastAuthFail = new Map<string, number>()

/** Record a 401, at most once per route per second (so a looping script can't flood the table). */
export function auditAuthFail(route: string, detail: { method?: string; path?: string; remote?: string }, now = Date.now()): boolean {
  const last = lastAuthFail.get(route) ?? 0
  if (now - last < 1000) return false
  lastAuthFail.set(route, now)
  audit('auth_fail', 'unknown', { target: route, detail })
  return true
}

export function resetAuditRateLimitForTests(): void {
  lastAuthFail.clear()
}
