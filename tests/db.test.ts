import { describe, it, expect, afterEach } from 'vitest'
import fs from 'fs'
import { getDb, closeDb, transaction, userVersion, paginate, clampLimit, SCHEMA_VERSION, InvalidCursorError, MAX_PAGE_SIZE, type Page } from '@lib/db'
import { getConfig } from '@lib/config'

afterEach(() => {
  closeDb()
  fs.rmSync(getConfig().dbPath, { force: true })
  fs.rmSync(getConfig().dbPath + '-wal', { force: true })
  fs.rmSync(getConfig().dbPath + '-shm', { force: true })
})

function names(type: 'table' | 'index'): string[] {
  return (getDb().prepare(`SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%'`).all(type) as { name: string }[])
    .map((r) => r.name)
    .sort()
}

function insertMessages(n: number, sameTimeEvery = 0): void {
  const stmt = getDb().prepare(`INSERT INTO messages (id, from_addr, to_addr, subject, body, created_at) VALUES (?, 'alice', 'bob', 's', 'b', ?)`)
  transaction(getDb(), () => {
    for (let i = 0; i < n; i++) {
      // Optionally give groups of rows the same timestamp, to exercise the id tiebreak.
      const t = sameTimeEvery ? Math.floor(i / sameTimeEvery) : i
      stmt.run(`m${String(i).padStart(5, '0')}`, new Date(Date.UTC(2026, 0, 1, 0, 0, 0, t)).toISOString())
    }
  })
}

function pageAll(limit: number, order: 'asc' | 'desc' = 'desc'): string[][] {
  const pages: string[][] = []
  let cursor: string | null = null
  do {
    const p: Page<{ id: string; created_at: string }> = paginate(getDb(), {
      table: 'messages',
      columns: 'id, created_at',
      timeCol: 'created_at',
      idCol: 'id',
      order,
      limit,
      cursor,
    })
    pages.push(p.items.map((r) => r.id))
    cursor = p.nextCursor
  } while (cursor)
  return pages
}

function insertOne(id: string): void {
  getDb()
    .prepare(`INSERT INTO messages (id, from_addr, to_addr, subject, body, created_at) VALUES (?, 'a', 'b', 's', 'b', ?)`)
    .run(id, new Date().toISOString())
}

describe('database', () => {
  it('creates the messages, audit and schedule_runs tables and their indexes', () => {
    expect(names('table')).toEqual(['audit', 'messages', 'schedule_runs'])
    expect(names('index')).toEqual([
      'audit_actor',
      'audit_target',
      'audit_ts',
      'messages_from',
      'messages_inbox',
      'messages_team',
      'messages_time',
      'messages_to_time',
      'schedule_runs_pending',
      'schedule_runs_task',
    ])
    expect(userVersion(getDb())).toBe(SCHEMA_VERSION)
    expect(SCHEMA_VERSION).toBe(5)
    expect((getDb().prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode).toBe('wal')
  })

  it('transaction() commits on return and rolls back everything on a throw', () => {
    const count = () => (getDb().prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n
    expect(transaction(getDb(), () => (insertOne('t1'), 'done'))).toBe('done')
    expect(count()).toBe(1)
    expect(() =>
      transaction(getDb(), () => {
        insertOne('t2')
        insertOne('t1') // duplicate primary key: throws
      }),
    ).toThrow()
    expect(count()).toBe(1) // t2 was rolled back too
    expect(getDb().isTransaction).toBe(false)
  })

  it('does not re-run migrations when reopened', () => {
    insertMessages(3)
    closeDb()
    // A re-run of a migration would fail ("table messages already exists").
    expect(() => getDb()).not.toThrow()
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n).toBe(3)
  })

  it('enforces the priority values', () => {
    expect(() =>
      getDb().prepare(`INSERT INTO messages (id, from_addr, to_addr, subject, body, priority, created_at) VALUES ('x','a','b','s','b','huge','t')`).run(),
    ).toThrow(/CHECK/)
  })
})

describe('paginate', () => {
  it('pages 120 rows as 50, 50, 20 with no duplicates or gaps (newest first)', () => {
    insertMessages(120)
    const pages = pageAll(50)
    expect(pages.map((p) => p.length)).toEqual([50, 50, 20])
    const all = pages.flat()
    expect(new Set(all).size).toBe(120)
    expect(all[0]).toBe('m00119')
    expect(all[119]).toBe('m00000')
  })

  it('breaks timestamp ties by id, without losing rows across page boundaries', () => {
    insertMessages(30, 7) // runs of 7 rows share a timestamp
    for (const order of ['asc', 'desc'] as const) {
      const all = pageAll(4, order).flat()
      expect(all).toHaveLength(30)
      expect(new Set(all).size).toBe(30)
    }
  })

  it('applies a WHERE clause together with the cursor', () => {
    insertMessages(10)
    getDb().prepare(`UPDATE messages SET to_addr = 'carol' WHERE id IN ('m00002','m00005','m00008')`).run()
    const p1 = paginate<{ id: string }>(getDb(), {
      table: 'messages',
      columns: 'id, created_at',
      where: 'to_addr = ?',
      params: ['carol'],
      timeCol: 'created_at',
      idCol: 'id',
      limit: 2,
    })
    expect(p1.items.map((r) => r.id)).toEqual(['m00008', 'm00005'])
    const p2 = paginate<{ id: string }>(getDb(), {
      table: 'messages',
      columns: 'id, created_at',
      where: 'to_addr = ?',
      params: ['carol'],
      timeCol: 'created_at',
      idCol: 'id',
      limit: 2,
      cursor: p1.nextCursor,
    })
    expect(p2.items.map((r) => r.id)).toEqual(['m00002'])
    expect(p2.nextCursor).toBeNull()
  })

  it('caps the page size at 200 and defaults to 50', () => {
    expect(clampLimit(1000)).toBe(MAX_PAGE_SIZE)
    expect(clampLimit(undefined)).toBe(50)
    expect(clampLimit(0)).toBe(1)
    insertMessages(250)
    const p = paginate(getDb(), { table: 'messages', columns: 'id, created_at', timeCol: 'created_at', idCol: 'id', limit: 1000 })
    expect(p.items).toHaveLength(200)
  })

  it('rejects a malformed cursor', () => {
    expect(() => paginate(getDb(), { table: 'messages', columns: 'id', timeCol: 'created_at', idCol: 'id', cursor: 'not-a-cursor' })).toThrow(
      InvalidCursorError,
    )
  })

  it('uses an index, not a sort, for inbox pages', () => {
    const plan = (
      getDb()
        .prepare(`EXPLAIN QUERY PLAN SELECT id FROM messages WHERE (to_addr = ?) AND ((created_at, id) < (?, ?)) ORDER BY created_at DESC, id DESC LIMIT 51`)
        .all('a', 't', 'i') as { detail: string }[]
    )
      .map((r) => r.detail)
      .join(' | ')
    expect(plan).toContain('messages_to_time')
    expect(plan).not.toContain('TEMP B-TREE')
  })
})
