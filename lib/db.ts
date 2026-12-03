/**
 * SQLite storage for messages and the audit log.
 * Agent and team definitions are NOT here: they live in JSON files.
 *
 * One connection per process, using Node's built-in synchronous SQLite
 * (`node:sqlite`, Node 22.5+; no native add-on to build), WAL mode,
 * migrations tracked with PRAGMA user_version.
 */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { getConfig } from '@lib/config'

export type Db = DatabaseSync

/**
 * Run `fn` in a transaction: COMMIT if it returns, ROLLBACK and rethrow if it
 * throws. Not reentrant (SQLite has no nested BEGIN); callers never nest it.
 */
export function transaction<T>(conn: Db, fn: () => T): T {
  conn.exec('BEGIN')
  try {
    const result = fn()
    conn.exec('COMMIT')
    return result
  } catch (err) {
    if (conn.isTransaction) conn.exec('ROLLBACK')
    throw err
  }
}

/** The database's PRAGMA user_version (the applied migration count). */
export function userVersion(conn: Db): number {
  return Number((conn.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
}

/** Applied in order; index i brings the schema to user_version i + 1. Never edit a released entry. */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    from_addr TEXT NOT NULL,
    to_addr TEXT NOT NULL,
    via_team TEXT,
    broadcast_id TEXT,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
    in_reply_to TEXT,
    created_at TEXT NOT NULL,
    read_at TEXT
  );
  CREATE INDEX messages_inbox ON messages(to_addr, read_at, created_at);
  CREATE INDEX messages_from  ON messages(from_addr, created_at);
  CREATE INDEX messages_team  ON messages(via_team, created_at);
  CREATE INDEX messages_time  ON messages(created_at);

  CREATE TABLE audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    actor TEXT NOT NULL,
    session_id TEXT,
    action TEXT NOT NULL,
    target TEXT,
    message_id TEXT,
    detail TEXT
  );
  CREATE INDEX audit_ts     ON audit(ts);
  CREATE INDEX audit_actor  ON audit(actor, ts);
  CREATE INDEX audit_target ON audit(target, ts);
  `,
  // 2: list queries walk an index in (time, id) order and stop after one page,
  // instead of sorting every matching row (see the load test).
  `
  CREATE INDEX messages_to_time ON messages(to_addr, created_at, id);
  DROP INDEX messages_time;
  CREATE INDEX messages_time ON messages(created_at, id);
  `,
  // 3: scheduled task runs. due_at is when the run was due (the
  // request time for a manual run); listing walks (task_id, due_at, id).
  `
  CREATE TABLE schedule_runs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    task_name TEXT NOT NULL,
    agent TEXT NOT NULL,
    trigger TEXT NOT NULL CHECK (trigger IN ('schedule','catch-up','manual')),
    due_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    outcome TEXT NOT NULL CHECK (outcome IN ('pending','delivered','skipped','missed','failed')),
    reason TEXT
  );
  CREATE INDEX schedule_runs_task ON schedule_runs(task_id, due_at, id);
  CREATE INDEX schedule_runs_pending ON schedule_runs(outcome) WHERE outcome = 'pending';
  `,
  // 4 and 5: reserved. Development builds before the first public release used
  // them for tables this version doesn't have; they are no-ops here so later
  // migrations line up with those databases.
  'SELECT 1',
  'SELECT 1',
]

export const SCHEMA_VERSION = MIGRATIONS.length

let db: Db | null = null

function migrate(conn: Db): void {
  const current = userVersion(conn)
  for (let v = current; v < MIGRATIONS.length; v++) {
    transaction(conn, () => {
      conn.exec(MIGRATIONS[v])
      conn.exec(`PRAGMA user_version = ${v + 1}`)
    })
  }
}

export function getDb(): Db {
  if (db) return db
  const conn = new DatabaseSync(getConfig().dbPath, { timeout: 5000 }) // busy timeout, ms
  conn.exec('PRAGMA journal_mode = WAL')
  conn.exec('PRAGMA synchronous = NORMAL')
  migrate(conn)
  db = conn
  return conn
}

/** Close the connection (tests, and server shutdown). The next getDb() reopens. */
export function closeDb(): void {
  db?.close()
  db = null
}

export const closeDbForTests = closeDb

/** ISO-8601 UTC with milliseconds, so string order is time order. */
export function nowIso(): string {
  return new Date().toISOString()
}

// ---------------------------------------------------------------------------
// Keyset pagination
// ---------------------------------------------------------------------------

export const DEFAULT_PAGE_SIZE = 50
export const MAX_PAGE_SIZE = 200

export class InvalidCursorError extends Error {
  readonly code = 'invalid_cursor'
  constructor() {
    super('Invalid pagination cursor')
  }
}

export interface PageQuery {
  /** Table name (internal constant, never user input). */
  table: string
  /** Column list to select (internal constant). */
  columns: string
  /** Optional WHERE clause with `?` placeholders (internal constant). */
  where?: string
  params?: unknown[]
  /** Sort column holding an ISO timestamp, and the unique tiebreaker column. */
  timeCol: string
  idCol: string
  /** 'desc' (newest first, the default) or 'asc'. */
  order?: 'asc' | 'desc'
  limit?: number
  cursor?: string | null
}

export interface Page<T> {
  items: T[]
  /** Opaque cursor for the next page, or null when there are no more rows. */
  nextCursor: string | null
}

function encodeCursor(time: unknown, id: unknown): string {
  return Buffer.from(JSON.stringify([time, id])).toString('base64url')
}

function decodeCursor(cursor: string): [string, string | number] {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && (typeof v[1] === 'string' || typeof v[1] === 'number')) {
      return [v[0], v[1]]
    }
  } catch {
    // fall through
  }
  throw new InvalidCursorError()
}

/** Clamp a requested page size to [1, MAX_PAGE_SIZE], defaulting to DEFAULT_PAGE_SIZE. */
export function clampLimit(limit?: number | null): number {
  if (limit === undefined || limit === null || !Number.isFinite(limit)) return DEFAULT_PAGE_SIZE
  return Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(limit)))
}

/**
 * One page of rows ordered by (timeCol, idCol), continuing after `cursor`.
 * Uses keyset pagination, never OFFSET, so deep pages stay fast.
 */
export function paginate<T extends Record<string, unknown>>(conn: Db, q: PageQuery): Page<T> {
  const limit = clampLimit(q.limit)
  const desc = (q.order ?? 'desc') === 'desc'
  const cmp = desc ? '<' : '>'
  const dir = desc ? 'DESC' : 'ASC'
  const conditions: string[] = []
  const params: unknown[] = []
  if (q.where) {
    conditions.push(`(${q.where})`)
    params.push(...(q.params ?? []))
  }
  if (q.cursor) {
    const [t, id] = decodeCursor(q.cursor)
    // A row-value comparison (not `t < ? OR (t = ? AND id < ?)`) so SQLite can seek an index on (time, id).
    conditions.push(`((${q.timeCol}, ${q.idCol}) ${cmp} (?, ?))`)
    params.push(t, id)
  }
  const whereSql = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  const sql = `SELECT ${q.columns} FROM ${q.table} ${whereSql} ORDER BY ${q.timeCol} ${dir}, ${q.idCol} ${dir} LIMIT ?`
  const rows = conn.prepare(sql).all(...(params as SQLInputValue[]), limit + 1) as unknown as T[]
  const hasMore = rows.length > limit
  const items = hasMore ? rows.slice(0, limit) : rows
  const last = items[items.length - 1]
  return {
    items,
    nextCursor: hasMore && last ? encodeCursor(last[q.timeCol], last[q.idCol]) : null,
  }
}
