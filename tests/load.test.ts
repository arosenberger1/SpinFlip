/**
 * Load test: with 50,000 messages and
 * 200,000 audit rows, the inbox, team-log and audit routes answer in under
 * 200 ms (median of 20 calls), and the server's RSS stays under 150 MB.
 *
 * The server runs as its own process so its memory is measured on its own.
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { spawn, type ChildProcess } from 'child_process'
import { getConfig } from '@lib/config'
import { getDb, closeDb, transaction } from '@lib/db'
import { createAgent, setAwakeCheckForTests } from '@lib/agents'
import { createTeam } from '@lib/teams'
import { ensureOperatorKey, operatorCookieValue } from '@lib/operator-auth'

const MESSAGES = 50_000
const AUDIT_ROWS = 200_000

async function seed(): Promise<void> {
  setAwakeCheckForTests(async () => false)
  const dir = fs.mkdtempSync(path.join(getConfig().home, 'w-'))
  const names = Array.from({ length: 12 }, (_, i) => `agent-${i}`)
  for (const n of names) await createAgent({ name: n, provider: 'claude', workingDirectory: dir })
  await createTeam({ name: 'dev', agentIds: names.slice(0, 8) })
  const parties = [...names, 'human']
  const pick = (i: number, salt: number) => parties[(i * 7 + salt) % parties.length]
  const t0 = Date.UTC(2026, 0, 1)
  const db = getDb()
  const msg = db.prepare(
    `INSERT INTO messages (id, from_addr, to_addr, via_team, broadcast_id, subject, body, priority, created_at, read_at)
     VALUES (?, ?, ?, ?, NULL, ?, ?, 'normal', ?, ?)`,
  )
  const body = 'x'.repeat(2000)
  transaction(db, () => {
    for (let i = 0; i < MESSAGES; i++) {
      const from = pick(i, 1)
      let to = pick(i, 5)
      if (to === from) to = 'human'
      const viaTeam = i % 5 === 0 ? 'dev' : null
      msg.run(crypto.randomUUID(), from, to, viaTeam, `subject ${i}`, body, new Date(t0 + i * 1000).toISOString(), i % 3 ? null : new Date(t0).toISOString())
    }
  })
  const aud = db.prepare(`INSERT INTO audit (ts, actor, session_id, action, target, message_id, detail) VALUES (?, ?, NULL, ?, ?, NULL, '{}')`)
  const actions = ['send', 'wake', 'hibernate', 'auth_fail']
  transaction(db, () => {
    for (let i = 0; i < AUDIT_ROWS; i++) {
      aud.run(new Date(t0 + i * 250).toISOString(), pick(i, 2), actions[i % 4], pick(i, 9))
    }
  })
  closeDb()
}

function startServerProcess(): Promise<{ child: ChildProcess; url: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
      cwd: getConfig().repoRoot,
      env: { ...process.env, PORT: '0', NODE_ENV: 'production' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    const timer = setTimeout(() => reject(new Error(`server did not start:\n${out}`)), 20_000)
    child.stdout!.on('data', (d) => {
      out += d.toString()
      const m = out.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)
      if (m) {
        clearTimeout(timer)
        resolve({ child, url: m[1] })
      }
    })
    child.stderr!.on('data', (d) => (out += d.toString()))
    child.on('exit', (code) => reject(new Error(`server exited (${code}):\n${out}`)))
  })
}

function rssMb(pid: number): number {
  const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8')
  return Number(/VmRSS:\s+(\d+) kB/.exec(status)![1]) / 1024
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]

describe.skipIf(process.platform !== 'linux')('load (50k messages, 200k audit rows)', () => {
  it('inbox, team log and audit answer in < 200 ms (median of 20); RSS < 150 MB', async () => {
    await seed()
    const { child, url } = await startServerProcess()
    try {
      const cookie = `sf_op=${operatorCookieValue(ensureOperatorKey(getConfig().operatorKeyFile))}`
      const routes = ['/api/messages/inbox', '/api/teams/dev/messages', '/api/teams/dev/audit']
      const report: Record<string, number> = {}
      for (const route of routes) {
        const times: number[] = []
        let cursor: string | null = null
        for (let i = 0; i < 20; i++) {
          // Alternate first pages and deeper pages, following the cursor.
          const q = cursor && i % 2 ? `?cursor=${encodeURIComponent(cursor)}` : ''
          const start = performance.now()
          const res = await fetch(url + route + q, { headers: { Cookie: cookie } })
          const page = (await res.json()) as { items: unknown[]; nextCursor: string | null }
          times.push(performance.now() - start)
          expect(res.status).toBe(200)
          expect(page.items.length).toBeGreaterThan(0)
          expect(JSON.stringify(page)).not.toContain('xxxxxxxxxx') // no bodies in lists
          cursor = page.nextCursor ?? cursor
        }
        report[route] = median(times)
      }
      const rss = rssMb(child.pid!)
      console.log('[load] median ms:', report, `rss ${rss.toFixed(1)} MB`)
      for (const ms of Object.values(report)) expect(ms).toBeLessThan(200)
      expect(rss).toBeLessThan(150)
    } finally {
      child.kill('SIGTERM')
      await new Promise((r) => child.once('exit', r))
    }
  }, 120_000)
})
