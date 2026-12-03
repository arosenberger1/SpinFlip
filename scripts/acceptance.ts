/**
 * Automated end-to-end acceptance run. Each criterion has a stable label: 2–18
 * cover teams, lifecycle, messaging, security, restarts, hand edits, crash
 * safety and load; S1 is scheduled tasks; M1–M4 are memory and context thresholds.
 *
 *   yarn acceptance
 *
 * Uses the fake provider, a temp HOME and SPINFLIP_HOME, a private tmux socket
 * and a free port. The server runs as its own process (so it can be restarted
 * and killed); agents run `spinflip` through the fake CLI's `!command` escape.
 * Prints one PASS or FAIL line per criterion and tears everything down. Installing
 * from the README and typing in the browser are checked by hand or by
 * `yarn check:ui`. S1 waits for a real minute boundary, so it adds up to about 90 s.
 */
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SOCKET = `sf-accept-${process.pid}`
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-accept-'))
const HOME = path.join(TMP, 'home') // the agents' shells get this HOME (history lands here, not in yours)
const DATA = path.join(TMP, 'data')
const WORK = path.join(TMP, 'work')
for (const d of [HOME, DATA, WORK]) fs.mkdirSync(d, { recursive: true })

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

// ── Server process ───────────────────────────────────────────────────────────

let port = 0
let server: ChildProcess | null = null
let serverLog = ''
let base = ''
let cookie = ''

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port
      s.close(() => resolve(p))
    })
    s.on('error', reject)
  })
}

const serverEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  HOME,
  SPINFLIP_HOME: DATA,
  SPINFLIP_TMUX_SOCKET: SOCKET,
  SPINFLIP_ENABLE_FAKE_PROVIDER: '1',
  PORT: String(port),
  NODE_ENV: 'production',
  SPINFLIP_HIDE_LOGIN_URL: '',
})

async function startServer(): Promise<void> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: REPO,
    env: serverEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  server = child
  let out = ''
  const loginUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start:\n${out}`)), 20_000)
    const onData = (d: Buffer) => {
      out += d.toString()
      serverLog += d.toString()
      const m = out.match(/Open (http:\/\/\S+login\?key=\S+) to log in/)
      if (m) {
        clearTimeout(timer)
        resolve(m[1])
      }
    }
    child.stdout!.on('data', onData)
    child.stderr!.on('data', onData)
    child.once('exit', (code) => reject(new Error(`server exited (${code}):\n${out}`)))
  })
  base = new URL(loginUrl).origin
  const res = await fetch(loginUrl, { redirect: 'manual' })
  cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]
  if (!cookie) throw new Error('login did not set a cookie')
}

async function stopServer(signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
  const child = server
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>((r) => child.once('exit', () => r()))
  child.kill(signal)
  await exited
  server = null
}

// ── HTTP (every response body is kept, to search for leaked tokens) ─────────

const responseBodies: string[] = []

async function http(method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; data: any }> {
  const isRaw = body instanceof Buffer
  const res = await fetch(base + p, {
    method,
    headers: {
      ...(isRaw ? { 'Content-Type': 'image/png' } : body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: isRaw ? body : body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  responseBodies.push(text)
  let data: any
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = text
  }
  return { status: res.status, data }
}

const op = (method: string, p: string, body?: unknown) => http(method, p, body, { Cookie: cookie })
async function opOk(method: string, p: string, body?: unknown): Promise<any> {
  const r = await op(method, p, body)
  if (r.status >= 400) throw new Error(`${method} ${p} → ${r.status} ${JSON.stringify(r.data)}`)
  return r.data
}

// ── tmux and agents ──────────────────────────────────────────────────────────

const tmux = (...args: string[]) =>
  execFileSync('tmux', ['-L', SOCKET, ...args], { encoding: 'utf8', env: { ...process.env, HOME }, stdio: ['ignore', 'pipe', 'pipe'] })
const pane = (name: string) => tmux('capture-pane', '-p', '-J', '-S', '-500', '-t', `=${name}:`)
const sessionExists = (name: string) => {
  try {
    tmux('has-session', '-t', `=${name}`)
    return true
  } catch {
    return false
  }
}

/** Every token seen during the run (read from the agents' process environment). */
const tokensSeen = new Set<string>()

function tokenOf(name: string): string {
  const pid = tmux('display-message', '-p', '-t', `=${name}:`, '#{pane_pid}').trim()
  const env = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')
  const t = env.find((e) => e.startsWith('SPINFLIP_TOKEN='))?.slice('SPINFLIP_TOKEN='.length)
  if (!t) throw new Error(`no SPINFLIP_TOKEN in ${name}'s shell environment`)
  tokensSeen.add(t)
  return t
}

async function waitFor<T>(what: string, fn: () => T | Promise<T>, ms = 10_000, every = 50): Promise<T> {
  const end = Date.now() + ms
  let last: unknown
  while (Date.now() < end) {
    try {
      const v = await fn()
      if (v) return v
    } catch (err) {
      last = err
    }
    await sleep(every)
  }
  throw new Error(`timed out waiting for ${what}${last ? ` (${(last as Error).message})` : ''}`)
}

let runSeq = 0
/** Make agent `name` run a shell command through the fake CLI; returns its output. */
async function agentRun(name: string, command: string, ms = 15_000): Promise<string> {
  const marker = `__done_${++runSeq}__`
  tmux('send-keys', '-t', `=${name}:`, '-l', `!${command} 2>&1; echo ${marker}`) // stderr too: the fake CLI shows only stdout
  tmux('send-keys', '-t', `=${name}:`, 'Enter')
  const re = new RegExp(`^${marker}$`, 'm')
  const text = await waitFor(`${name} to run: ${command}`, () => (re.test(pane(name)) ? pane(name) : ''), ms)
  const lines = text.split('\n')
  const end = lines.findIndex((l) => l === marker)
  const start = lines
    .slice(0, end)
    .map((l) => l.includes(marker))
    .lastIndexOf(true)
  return lines.slice(start + 1, end).join('\n')
}

async function statusOf(name: string): Promise<string> {
  return (await opOk('GET', `/api/agents/${name}`)).status
}

function db(): DatabaseSync {
  const file = path.join(DATA, 'spinflip.db')
  if (!fs.existsSync(file)) throw new Error(`no database at ${file}`)
  return new DatabaseSync(file, { readOnly: true })
}
/** Run `fn` in one transaction (bulk inserts). This script stays independent of lib/. */
function inTransaction(d: DatabaseSync, fn: () => void): void {
  d.exec('BEGIN')
  try {
    fn()
    d.exec('COMMIT')
  } catch (err) {
    if (d.isTransaction) d.exec('ROLLBACK')
    throw err
  }
}
function count(sql: string, ...args: SQLInputValue[]): number {
  const d = db()
  try {
    return (d.prepare(sql).get(...args) as { n: number }).n
  } finally {
    d.close()
  }
}

/** A plain RGB PNG, generated (no image files in the repo). */
function png(width: number, height: number, seed: number): Buffer {
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (buf: Buffer) => {
    let c = 0xffffffff
    for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type), data])
    const sum = Buffer.alloc(4)
    sum.writeUInt32BE(crc(body))
    return Buffer.concat([len, body, sum])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = y * (width * 3 + 1) + 1 + x * 3
      raw[o] = (x * 255) / width
      raw[o + 1] = (y * 255) / height
      raw[o + 2] = (seed * 70) % 256
    }
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

function runCli(args: string[], env: Record<string, string>): { code: number; out: string } {
  try {
    const out = execFileSync(process.execPath, [path.join(REPO, 'bin', 'spinflip.mjs'), ...args], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { code: 0, out }
  } catch (err) {
    const e = err as { status: number; stdout: string; stderr: string }
    return { code: e.status, out: `${e.stdout}${e.stderr}` }
  }
}

// ── Criteria ─────────────────────────────────────────────────────────────────

let failures = 0
async function criterion(n: number | string, title: string, fn: () => Promise<string | void>): Promise<void> {
  const t0 = Date.now()
  try {
    const detail = await fn()
    console.log(`PASS ${String(n).padStart(2)}  ${title}${detail ? ` — ${detail}` : ''} (${((Date.now() - t0) / 1000).toFixed(1)} s)`)
  } catch (err) {
    failures++
    console.log(`FAIL ${String(n).padStart(2)}  ${title} — ${(err as Error).message}`)
  }
}

const AGENTS = ['ada', 'bea', 'cy'] // stand-ins for the Claude, Codex and Cursor agents
const START_PROMPT = 'hello, I am ${agentName} in ${workingDirectory} on ${teams}'

async function main(): Promise<void> {
  port = await freePort()
  await startServer()
  console.log(`acceptance: server on ${base}, tmux socket ${SOCKET}, temp dir ${TMP}`)

  await criterion(2, 'team "demo" with 3 agents, each with an uploaded avatar', async () => {
    for (const [i, name] of AGENTS.entries()) {
      const a = await opOk('POST', '/api/agents', { name, provider: 'fake', workingDirectory: WORK, startPrompt: START_PROMPT })
      await opOk('PUT', `/api/agents/${a.id}/avatar`, png(300 + i * 50, 200, i))
    }
    await opOk('POST', '/api/teams', { name: 'demo', agentIds: AGENTS, leadAgentId: AGENTS[0] })
    const team = await opOk('GET', '/api/teams/demo')
    const names = team.members.map((m: any) => m.name).sort()
    if (names.join() !== AGENTS.join()) throw new Error(`members: ${names}`)
    const withAvatar = team.members.filter((m: any) => m.avatarFile)
    if (withAvatar.length !== 3) throw new Error(`${withAvatar.length} of 3 have an avatar`)
    return `members ${names.join(', ')}, all with avatars`
  })

  await criterion(3, 'waking each agent launches its CLI in its directory, submits the start prompt, and shows online', async () => {
    const results = await Promise.all(AGENTS.map((name) => opOk('POST', `/api/agents/${name}/wake`, {})))
    for (const [i, name] of AGENTS.entries()) {
      if (results[i].status !== 'online' || (await statusOf(name)) !== 'online') throw new Error(`${name} is ${results[i].status}`)
      const cwd = tmux('display-message', '-p', '-t', `=${name}:`, '#{pane_current_path}').trim()
      if (fs.realpathSync(cwd) !== fs.realpathSync(WORK)) throw new Error(`${name} runs in ${cwd}`)
      const cmd = tmux('display-message', '-p', '-t', `=${name}:`, '#{pane_current_command}').trim()
      if (cmd !== 'node') throw new Error(`${name} runs ${cmd}`)
      const want = `received: hello, I am ${name} in ${WORK} on demo`
      if (!pane(name).includes(want)) throw new Error(`${name}: start prompt not submitted`)
      tokenOf(name)
    }
    return 'all three online in the right directory; start prompts rendered and submitted'
  })

  await criterion(4, '`spinflip send <teammate>` delivers, and the notice shows within 2 s', async () => {
    const t0 = Date.now()
    const out = await agentRun('ada', 'spinflip send bea hi ping')
    if (!/sent 1 message/.test(out)) throw new Error(`send said: ${out}`)
    await waitFor('the notice in bea', () => /received: \[MESSAGE\] From: ada — hi — run: spinflip read /.test(pane('bea')), 5000)
    const ms = Date.now() - t0
    if (ms > 2000) throw new Error(`notice took ${ms} ms`)
    return `notice in bea ${ms} ms after the send`
  })

  await criterion(5, '`spinflip send` from a hand-made shell (no or made-up token) is rejected, nothing stored', async () => {
    const before = count('SELECT count(*) AS n FROM messages')
    const none = runCli(['send', 'bea', 'x', 'y'], { SPINFLIP_URL: base })
    if (none.code !== 2 || !none.out.includes('not inside a SpinFlip agent session')) throw new Error(`no token: ${none.code} ${none.out}`)
    const fake = runCli(['send', 'bea', 'x', 'y'], { SPINFLIP_URL: base, SPINFLIP_TOKEN: crypto.randomBytes(32).toString('base64url') })
    if (fake.code !== 1 || !/unauthori[sz]ed/i.test(fake.out)) throw new Error(`made-up token: ${fake.code} ${fake.out}`)
    const raw = await http('POST', '/api/messages', { to: 'bea', subject: 'x', body: 'y' })
    if (raw.status !== 401) throw new Error(`API without a token: ${raw.status}`)
    const after = count('SELECT count(*) AS n FROM messages')
    if (after !== before) throw new Error(`${after - before} message(s) stored`)
    return `no token → exit 2; made-up token → 401 (exit 1); bare API call → 401; 0 messages stored`
  })

  await criterion(6, 'an agent cannot send as another agent', async () => {
    const out = await agentRun('ada', 'spinflip send bea subj body --from cy')
    if (!out.includes('there is no --from option')) throw new Error(`--from was not refused: ${out}`)
    const sent = await agentRun('ada', 'spinflip send bea from-check body')
    if (!/sent 1 message/.test(sent)) throw new Error(sent)
    const d = db()
    const row = d.prepare(`SELECT from_addr AS f FROM messages WHERE subject = 'from-check'`).get() as { f: string }
    d.close()
    if (row.f !== 'ada') throw new Error(`stored from = ${row.f}`)
    return "--from refused by the CLI; the stored sender is the token's agent"
  })

  await criterion(7, "agent A wakes and hibernates agent B; B's token stops working", async () => {
    const cyToken = tokenOf('cy')
    const h = await agentRun('ada', 'spinflip hibernate cy --no-summary')
    if (!h.includes('cy: hibernated')) throw new Error(`hibernate said: ${h}`)
    if (sessionExists('cy')) throw new Error('cy session still exists')
    const who = await http('GET', '/api/whoami', undefined, { Authorization: `Bearer ${cyToken}` })
    if (who.status !== 401) throw new Error(`cy's old token → ${who.status}`)
    const w = await agentRun('ada', 'spinflip wake cy', 30_000)
    if (!w.includes('cy: online')) throw new Error(`wake said: ${w}`)
    if ((await statusOf('cy')) !== 'online') throw new Error('cy not online')
    tokenOf('cy')
    return 'ada hibernated cy (session gone, old token → 401) and woke it again (online)'
  })

  await criterion(8, 'a message sent to a hibernated agent is in its inbox after its next wake', async () => {
    await agentRun('ada', 'spinflip hibernate cy --no-summary')
    const s = await agentRun('ada', 'spinflip send cy while-you-slept body')
    if (!/sent 1 message/.test(s)) throw new Error(s)
    await agentRun('ada', 'spinflip wake cy', 30_000)
    tokenOf('cy')
    const inbox = await agentRun('cy', 'spinflip inbox --unread')
    if (!inbox.includes('while-you-slept')) throw new Error(`cy's inbox: ${inbox}`)
    return "cy's `spinflip inbox --unread` lists it"
  })

  await criterion(9, 'operator → team:demo reaches all 3; `spinflip send human` reaches the operator inbox as unread', async () => {
    const r = await opOk('POST', '/api/messages', { to: 'team:demo', subject: 'standup', body: 'status please' })
    if (r.ids.length !== 3) throw new Error(`${r.ids.length} messages`)
    for (const name of AGENTS) {
      await waitFor(`the team notice in ${name}`, () => pane(name).includes('received: [MESSAGE] From: human — standup'), 5000)
    }
    const before = (await opOk('GET', '/api/messages/inbox?unread=1')).items.length
    const out = await agentRun('bea', 'spinflip send human status all-good')
    if (!/sent 1 message/.test(out)) throw new Error(out)
    const items = (await opOk('GET', '/api/messages/inbox?unread=1')).items
    const m = items.find((i: any) => i.subject === 'status' && i.from === 'bea')
    if (!m || m.readAt) throw new Error('not in the operator inbox as unread')
    return `3 members got it (and the notice); unread ${before} → ${items.length}`
  })

  await criterion(11, '`spinflip wake <agent> --dir <worktree>` uses that directory for the session only', async () => {
    const wt = path.join(TMP, 'worktree-task-1')
    fs.mkdirSync(wt)
    await agentRun('ada', 'spinflip hibernate cy --no-summary')
    const w = await agentRun('ada', `spinflip wake cy --dir ${wt}`, 30_000)
    if (!w.includes('cy: online')) throw new Error(w)
    tokenOf('cy')
    const cwd = tmux('display-message', '-p', '-t', '=cy:', '#{pane_current_path}').trim()
    if (fs.realpathSync(cwd) !== fs.realpathSync(wt)) throw new Error(`cy runs in ${cwd}`)
    const stored = (await opOk('GET', '/api/agents/cy')).workingDirectory
    if (stored !== WORK) throw new Error(`stored directory changed to ${stored}`)
    return 'cy runs in the worktree; its stored directory is unchanged'
  })

  await criterion(12, 'after a server restart, definitions and messages remain; sessions show orphaned, old tokens fail', async () => {
    const msgs = count('SELECT count(*) AS n FROM messages')
    const adaToken = tokenOf('ada')
    await stopServer('SIGTERM')
    await startServer()
    const team = await opOk('GET', '/api/teams/demo')
    if (team.members.length !== 3) throw new Error('team lost members')
    if ((await opOk('GET', '/api/agents')).agents.length !== 3) throw new Error('agents lost')
    if (count('SELECT count(*) AS n FROM messages') !== msgs) throw new Error('messages changed')
    // The status checker runs every 2 s; give it a few passes.
    await waitFor('all three to show orphaned', async () => (await Promise.all(AGENTS.map(statusOf))).every((s) => s === 'orphaned'), 6000, 200)
    const old = await http('GET', '/api/whoami', undefined, { Authorization: `Bearer ${adaToken}` })
    if (old.status !== 401) throw new Error(`old token → ${old.status}`)
    for (const name of AGENTS) {
      const r = await opOk('POST', `/api/agents/${name}/restart`, {})
      if (r.status !== 'online') throw new Error(`restart ${name}: ${r.status}`)
      tokenOf(name)
    }
    return `team, 3 agents and ${msgs} messages kept; live sessions orphaned, old token 401; Restart brings them back online`
  })

  await criterion(14, "a `from` sent to the messaging API is rejected; the stored sender is the token's agent", async () => {
    const auth = { Authorization: `Bearer ${tokenOf('ada')}` }
    const before = count('SELECT count(*) AS n FROM messages')
    const r = await http('POST', '/api/messages', { from: 'bea', to: 'cy', subject: 'spoof', body: 'x' }, auth)
    if (r.status !== 400 || r.data?.error?.code !== 'from_not_allowed') throw new Error(`with from → ${r.status} ${JSON.stringify(r.data)}`)
    if (count('SELECT count(*) AS n FROM messages') !== before) throw new Error('something was stored')
    const ok = await http('POST', '/api/messages', { to: 'cy', subject: 'plain', body: 'x' }, auth)
    if (ok.status !== 201) throw new Error(`plain send → ${ok.status}`)
    const d = db()
    const row = d.prepare('SELECT from_addr AS f FROM messages WHERE id = ?').get(ok.data.ids[0]) as { f: string }
    d.close()
    if (row.f !== 'ada') throw new Error(`stored from = ${row.f}`)
    return '400 from_not_allowed, nothing stored; a plain send is stored as from ada'
  })

  await criterion(13, 'tokens never appear in scrollback, tmux environment, shell history, server logs or API responses', async () => {
    const tokens = [...tokensSeen]
    if (tokens.length < 3) throw new Error(`only ${tokens.length} tokens collected`)
    const places: Record<string, string> = {}
    for (const name of AGENTS) {
      places[`${name} scrollback`] = tmux('capture-pane', '-p', '-S', '-', '-t', `=${name}:`)
      places[`${name} tmux environment`] = tmux('show-environment', '-t', `=${name}`)
      if (/^SPINFLIP_TOKEN=/m.test(places[`${name} tmux environment`])) throw new Error(`SPINFLIP_TOKEN is set in ${name}'s tmux environment`)
    }
    places['global tmux environment'] = tmux('show-environment', '-g')
    // End the sessions so the shells write their history, then read it.
    for (const name of AGENTS) await opOk('POST', `/api/agents/${name}/hibernate`, { summary: false })
    await sleep(500)
    for (const f of fs.readdirSync(HOME)) {
      const p = path.join(HOME, f)
      if (fs.statSync(p).isFile()) places[`~/${f}`] = fs.readFileSync(p, 'utf8')
    }
    const historyFiles = Object.keys(places).filter((k) => k.includes('history'))
    places['server log'] = serverLog
    places['API responses'] = responseBodies.join('\n')
    for (const [where, text] of Object.entries(places)) {
      for (const t of tokens) if (text.includes(t)) throw new Error(`a token appears in ${where}`)
    }
    return `${tokens.length} tokens checked against scrollback, tmux environments, ${historyFiles.join(', ') || 'shell history (none written)'}, the server log and ${responseBodies.length} API responses`
  })

  await criterion(15, 'every send, wake and hibernate above is in the team audit log with actor, action and target', async () => {
    const rows: any[] = []
    let cursor = ''
    do {
      const page = await opOk('GET', `/api/teams/demo/audit?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
      rows.push(...page.items)
      cursor = page.nextCursor ?? ''
    } while (cursor)
    const has = (actor: string, action: string, target: string) => rows.some((r) => r.actor === actor && r.action === action && r.target === target)
    const expected: [string, string, string][] = [
      ['ada', 'send', 'bea'], // 4
      ['ada', 'hibernate', 'cy'], // 7, 8
      ['ada', 'wake', 'cy'], // 7, 8
      ['ada', 'send', 'cy'], // 8
      ['human', 'send', 'team:demo'], // 9
      ['bea', 'send', 'human'], // 9
      ['human', 'wake', 'ada'], // 3
    ]
    const missing = expected.filter((e) => !has(...e))
    if (missing.length) throw new Error(`missing: ${missing.map((m) => m.join(' ')).join('; ')}`)
    const agentRows = rows.filter((r) => AGENTS.includes(r.actor))
    if (agentRows.some((r) => !r.sessionId)) throw new Error('an agent row has no session id')
    return `${rows.length} rows; all ${expected.length} expected entries present, agent rows carry session ids`
  })

  await criterion(16, 'hand edits to teams.json show within 5 s; an invalid file is reported and never overwritten', async () => {
    await opOk('POST', '/api/agents', { name: 'dee', provider: 'fake', workingDirectory: WORK })
    const dee = (await opOk('GET', '/api/agents/dee')).id
    const file = path.join(DATA, 'teams.json')
    const json = JSON.parse(fs.readFileSync(file, 'utf8'))
    json.teams[0].agentIds.push(dee)
    const write = (text: string) => {
      fs.writeFileSync(`${file}.tmp-edit`, text)
      fs.renameSync(`${file}.tmp-edit`, file)
    }
    const t0 = Date.now()
    write(JSON.stringify(json, null, 2))
    await waitFor('the new member', async () => (await opOk('GET', '/api/teams/demo')).members.some((m: any) => m.name === 'dee'), 5000, 100)
    const seenMs = Date.now() - t0
    const broken = '{ "version": 1, "teams": [ { "name": "Not A Valid Name!" } ] }\n'
    write(broken)
    const health = await waitFor(
      'the error',
      async () => {
        const h = await opOk('GET', '/api/definitions/health')
        return h.teams.ok ? null : h.teams
      },
      5000,
      100,
    )
    const still = await opOk('GET', '/api/teams/demo')
    if (still.members.length !== 4) throw new Error('last valid teams not kept')
    const patch = await op('PATCH', '/api/teams/demo', { description: 'try to overwrite' })
    if (patch.status !== 409) throw new Error(`edit while invalid → ${patch.status}`)
    if (fs.readFileSync(file, 'utf8') !== broken) throw new Error('the broken file was overwritten')
    write(JSON.stringify(json, null, 2))
    await waitFor('health to recover', async () => (await opOk('GET', '/api/definitions/health')).teams.ok, 5000, 100)
    return `member shown after ${seenMs} ms; invalid file → "${health.errors[0]}", last valid teams kept, edits refused (409), file untouched`
  })

  await criterion(17, 'kill -9 during a burst of agent and team edits leaves agents.json and teams.json valid', async () => {
    let round = 0
    for (const delay of [150, 400, 900]) {
      round++
      let stop = false
      const burst = (async () => {
        for (let i = 0; !stop; i++) {
          const name = `burst-${round}-${i}`
          await Promise.allSettled([
            op('POST', '/api/agents', { name, provider: 'fake', workingDirectory: WORK }),
            op('PATCH', '/api/agents/dee', { label: `label ${round}-${i}` }),
            op('POST', '/api/teams', { name: `t-${round}-${i}` }),
            op('PATCH', '/api/teams/demo', { description: `edit ${round}-${i}` }),
          ])
        }
      })().catch(() => undefined)
      await sleep(delay)
      await stopServer('SIGKILL')
      stop = true
      await burst
      for (const f of ['agents.json', 'teams.json']) {
        const parsed = JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8'))
        if (parsed.version !== 1) throw new Error(`${f}: bad version after kill ${round}`)
      }
      await startServer()
      const h = await opOk('GET', '/api/definitions/health')
      if (!h.agents.ok || !h.teams.ok) throw new Error(`round ${round}: ${JSON.stringify(h)}`)
    }
    const agents = (await opOk('GET', '/api/agents')).agents.length
    const teams = (await opOk('GET', '/api/teams')).teams.length
    return `3 kills mid-burst; both files parse and validate after each (now ${agents} agents, ${teams} teams)`
  })

  await criterion(
    'S1',
    'scheduled tasks: a hibernated agent is woken with the task prompt only; a busy agent gets it once idle; history shows both',
    async () => {
      // eve: hibernated, with a start prompt that must NOT be typed. dee: awake, made busy.
      const eve = await opOk('POST', '/api/agents', { name: 'eve', provider: 'fake', workingDirectory: WORK, startPrompt: START_PROMPT })
      const dee = await opOk('GET', '/api/agents/dee')
      if ((await opOk('POST', '/api/agents/dee/wake', {})).status !== 'online') throw new Error('dee did not wake')
      const taskDir = path.join(TMP, 'schedule-dir')
      fs.mkdirSync(taskDir)

      // Due at the next whole minute at least 15 s away (UTC, so the runner's zone doesn't matter).
      let dueMs = Math.ceil((Date.now() + 1) / 60_000) * 60_000
      if (dueMs - Date.now() < 15_000) dueMs += 60_000
      const d = new Date(dueMs)
      const time = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
      const days = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
      const create = (name: string, agentId: string, prompt: string, extra: Record<string, unknown> = {}) =>
        opOk('POST', '/api/schedules', { name, agentId, time, days, timeZone: 'UTC', prompt, enabled: true, ...extra })
      const wakeTask = await create('wake-eve', eve.id, 'nightly report for ${agentName}', { workingDirectory: taskDir })
      const busyTask = await create('busy-dee', dee.id, 'scheduled cleanup for ${agentName}')
      if (wakeTask.nextRunAt !== d.toISOString()) throw new Error(`next run ${wakeTask.nextRunAt}, expected ${d.toISOString()}`)

      // dee "works" (live output, composer still open, as a real CLI mid-turn) until the flag file appears.
      const flag = path.join(TMP, 'dee-idle')
      tmux('send-keys', '-t', '=dee:', '-l', `/busy-until ${flag}`)
      tmux('send-keys', '-t', '=dee:', 'Enter')

      const waitMs = dueMs - Date.now() + 30_000
      await waitFor('the busy task to start its run', async () => (await opOk('GET', `/api/schedules/${busyTask.id}`)).running, waitMs, 500)
      await sleep(7000) // longer than a retry: the prompt must still be held back
      if (pane('dee').includes('scheduled cleanup')) throw new Error('the prompt was typed while dee was busy')
      const held = await opOk('GET', `/api/schedules/${busyTask.id}`)
      if (!held.running) throw new Error(`the busy run ended while dee was busy: ${JSON.stringify(held.lastRun)}`)
      fs.writeFileSync(flag, '')
      const idleAt = Date.now()
      await waitFor('the prompt in dee', () => pane('dee').includes('received: scheduled cleanup for dee'), 20_000, 200)
      const deliveredAfterMs = Date.now() - idleAt
      const dp = pane('dee')
      if (dp.includes('received while busy')) throw new Error('the prompt was typed while dee was busy')
      if (dp.split('received: scheduled cleanup').length !== 2) throw new Error('the prompt was typed more than once')
      if (dp.indexOf('received: scheduled cleanup') < dp.lastIndexOf('busy-done')) throw new Error('the prompt arrived before dee went idle')

      // eve was woken with the task prompt, in the task's directory, without its start prompt.
      await waitFor('eve to be online', async () => (await statusOf('eve')) === 'online', 30_000, 200)
      await waitFor('the task prompt in eve', () => pane('eve').includes('received: nightly report for eve'), 15_000, 200)
      if (pane('eve').includes('received: hello, I am')) throw new Error("eve's start prompt was typed too")
      const cwd = tmux('display-message', '-p', '-t', '=eve:', '#{pane_current_path}').trim()
      if (fs.realpathSync(cwd) !== fs.realpathSync(taskDir)) throw new Error(`eve runs in ${cwd}`)
      if ((await opOk('GET', '/api/agents/eve')).workingDirectory !== WORK) throw new Error("eve's stored directory changed")

      // Both histories: one scheduled run each, delivered, due at the scheduled minute; both audited.
      const summary: string[] = []
      for (const t of [wakeTask, busyTask]) {
        const runs = await waitFor(
          `${t.name}'s run to finish`,
          async () => {
            const page = await opOk('GET', `/api/schedules/${t.id}/runs`)
            return page.items.length === 1 && page.items[0].outcome !== 'pending' ? page.items : null
          },
          10_000,
          200,
        )
        const r = runs[0]
        if (r.outcome !== 'delivered' || r.trigger !== 'schedule' || r.dueAt !== d.toISOString()) throw new Error(`${t.name}: ${JSON.stringify(r)}`)
        const lateS = (Date.parse(r.startedAt) - dueMs) / 1000
        summary.push(`${t.name} delivered (started ${lateS.toFixed(0)} s after ${time} UTC)`)
      }
      const audited = count(
        `SELECT count(*) AS n FROM audit WHERE action = 'schedule' AND actor = 'scheduler' AND json_extract(detail, '$.outcome') = 'delivered'`,
      )
      if (audited !== 2) throw new Error(`${audited} delivered schedule rows in the audit log`)
      for (const name of ['eve', 'dee']) await opOk('POST', `/api/agents/${name}/hibernate`, { summary: false })
      return `${summary.join('; ')}; dee's prompt held while busy, typed ${(deliveredAfterMs / 1000).toFixed(1)} s after it went idle; eve ran in the task directory without its start prompt; 2 audit rows`
    },
  )

  // Memory and context thresholds. fay works in her own directory, so her
  // .fake-checkpoint file (how the fake agent answers checkpoint requests) affects no one else.
  const FAY_WORK = path.join(TMP, 'work-fay')
  fs.mkdirSync(FAY_WORK, { recursive: true })
  const type = (name: string, text: string) => {
    tmux('send-keys', '-t', `=${name}:`, '-l', text)
    tmux('send-keys', '-t', `=${name}:`, 'Enter')
  }
  const thresholdRows = () => count(`SELECT count(*) AS n FROM audit WHERE action = 'threshold_action' AND target = 'fay'`)

  await criterion('M1', 'upgrade: with no threshold settings, a report at 95% does nothing; memory is on', async () => {
    const s = await opOk('GET', '/api/settings')
    if (s.contextThreshold.enabled !== false || s.memory !== true) throw new Error(`defaults: ${JSON.stringify(s)}`)
    await opOk('POST', '/api/agents', { name: 'fay', provider: 'fake', workingDirectory: FAY_WORK })
    await opOk('POST', '/api/agents/fay/wake', {})
    type('fay', '/context 95')
    await waitFor('the 95% report', async () => (await opOk('GET', '/api/agents/fay')).live?.contextPct === 95, 5000, 100)
    await sleep(1500)
    const n = count(`SELECT count(*) AS n FROM audit WHERE (action LIKE 'checkpoint%' OR action = 'threshold_action') AND target = 'fay'`)
    if (n !== 0) throw new Error(`${n} checkpoint or threshold rows`)
    return 'settings default to memory on, threshold off; 95% context reported and nothing happened'
  })

  await criterion('M2', 'memory on, restart at 60%: a checkpoint, then a new session that is told to fetch its memory', async () => {
    await opOk('PATCH', '/api/agents/fay', { contextThreshold: { enabled: true, thresholdPct: 60, action: 'restart' } })
    type('fay', '/context 65')
    await waitFor('the restart', () => thresholdRows() === 1, 30_000, 200)
    const cps = (await opOk('GET', '/api/agents/fay/checkpoints')).checkpoints
    if (cps.length !== 1 || cps[0].reason !== 'threshold' || cps[0].contextPct !== 65) throw new Error(`checkpoints: ${JSON.stringify(cps)}`)
    await waitFor('fay online', async () => (await statusOf('fay')) === 'online', 15_000, 200)
    await waitFor('the brief line', () => pane('fay').includes('received: Before acting on anything else, run `spinflip brief`'), 10_000)
    const outcome = count(`SELECT count(*) AS n FROM audit WHERE action = 'threshold_action' AND json_extract(detail, '$.outcome') = 'done'`)
    if (outcome !== 1) throw new Error('threshold_action not done')
    return `checkpoint ${cps[0].id} at 65%, restart done, the new session was told to run spinflip brief`
  })

  await criterion('M3', 'memory off, compact at 60%: the CLI compacts straight away, with no checkpoint', async () => {
    await opOk('PATCH', '/api/agents/fay', { memory: false, contextThreshold: { enabled: true, thresholdPct: 60, action: 'compact' } })
    type('fay', '/context 20') // the restarted session's first report, below the threshold: armed
    await sleep(800)
    type('fay', '/context 80')
    await waitFor('the compact', () => pane('fay').includes('compacted (context 27%)'), 15_000)
    await waitFor('the audit row', () => thresholdRows() === 2, 5000, 100)
    const cps = (await opOk('GET', '/api/agents/fay/checkpoints')).checkpoints
    if (cps.length !== 1) throw new Error(`a checkpoint was saved with memory off: ${cps.length}`)
    // The pane is the session M2's restart started: it must have received no checkpoint request
    // (the fake agent prints this line once per request), and only M2's checkpoint was saved.
    if (pane('fay').includes('checkpoint requested: ')) throw new Error('a checkpoint request was typed with memory off')
    if (count(`SELECT count(*) AS n FROM audit WHERE action = 'checkpoint_saved' AND target = 'fay'`) !== 1)
      throw new Error('a checkpoint was saved with memory off')
    return 'compacted from 80% to 27%; no checkpoint request, no checkpoint'
  })

  await criterion('M4', 'a checkpoint that fails (the agent saves an invalid one twice) flags the agent and keeps it online', async () => {
    await opOk('PATCH', '/api/agents/fay', { memory: true, contextThreshold: null })
    fs.writeFileSync(path.join(FAY_WORK, '.fake-checkpoint'), 'invalid')
    const r = await op('POST', '/api/agents/fay/hibernate', {})
    if (r.status !== 202) throw new Error(`hibernate with summary: ${r.status}`)
    const flagged = await waitFor('the flag', async () => (await opOk('GET', '/api/agents/fay')).attentionReason, 15_000, 200)
    if ((await statusOf('fay')) !== 'online') throw new Error('fay is no longer online')
    if (count(`SELECT count(*) AS n FROM audit WHERE action = 'checkpoint_failed' AND target = 'fay'`) !== 1) throw new Error('no checkpoint_failed row')
    await opOk('POST', '/api/agents/fay/hibernate', { summary: false })
    return `flag "${flagged}"; fay stayed online until a plain hibernate`
  })

  await criterion(18, 'with 50,000 messages and 200,000 audit rows, inbox, team log and audit answer < 200 ms; RSS < 150 MB', async () => {
    await stopServer('SIGTERM')
    const d = new DatabaseSync(path.join(DATA, 'spinflip.db'))
    const parties = [...AGENTS, 'dee', 'human']
    const t0 = Date.UTC(2026, 0, 1)
    const body = 'x'.repeat(2000)
    const msg = d.prepare(
      `INSERT INTO messages (id, from_addr, to_addr, via_team, broadcast_id, subject, body, priority, created_at, read_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?, 'normal', ?, ?)`,
    )
    inTransaction(d, () => {
      for (let i = 0; i < 50_000; i++) {
        const from = parties[i % parties.length]
        const to = parties[(i * 3 + 1) % parties.length] === from ? 'human' : parties[(i * 3 + 1) % parties.length]
        msg.run(
          crypto.randomUUID(),
          from,
          to,
          i % 5 === 0 ? 'demo' : null,
          `bulk ${i}`,
          body,
          new Date(t0 + i * 1000).toISOString(),
          i % 3 ? null : new Date(t0).toISOString(),
        )
      }
    })
    const aud = d.prepare(`INSERT INTO audit (ts, actor, session_id, action, target, message_id, detail) VALUES (?, ?, NULL, ?, ?, NULL, '{}')`)
    const actions = ['send', 'wake', 'hibernate', 'auth_fail']
    inTransaction(d, () => {
      for (let i = 0; i < 200_000; i++)
        aud.run(new Date(t0 + i * 250).toISOString(), parties[i % parties.length], actions[i % 4], parties[(i + 2) % parties.length])
    })
    const total = (d.prepare('SELECT count(*) AS n FROM messages').get() as { n: number }).n
    const audits = (d.prepare('SELECT count(*) AS n FROM audit').get() as { n: number }).n
    d.close()
    await startServer()
    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]
    const report: Record<string, number> = {}
    for (const [label, p] of [
      ['inbox', '/api/messages/inbox'],
      ['team log', '/api/teams/demo/messages'],
      ['audit', '/api/teams/demo/audit'],
    ] as const) {
      const times: number[] = []
      for (let i = 0; i < 20; i++) {
        const t = performance.now()
        await opOk('GET', p)
        times.push(performance.now() - t)
      }
      report[label] = median(times)
    }
    const rss = Number(/VmRSS:\s+(\d+) kB/.exec(fs.readFileSync(`/proc/${server!.pid}/status`, 'utf8'))![1]) / 1024
    const slow = Object.entries(report).filter(([, ms]) => ms >= 200)
    if (slow.length) throw new Error(`slow: ${JSON.stringify(report)}`)
    if (rss >= 150) throw new Error(`RSS ${rss.toFixed(0)} MB`)
    const fmt = Object.entries(report)
      .map(([k, v]) => `${k} ${v.toFixed(1)} ms`)
      .join(', ')
    return `${total} messages, ${audits} audit rows: median ${fmt}; RSS ${rss.toFixed(0)} MB`
  })
}

async function teardown(): Promise<void> {
  await stopServer('SIGTERM').catch(() => undefined)
  try {
    tmux('kill-server')
  } catch {
    // no server left
  }
  const dir = process.env.TMUX_TMPDIR || '/tmp'
  fs.rmSync(path.join(dir, `tmux-${process.getuid!()}`, SOCKET), { force: true })
  fs.rmSync(TMP, { recursive: true, force: true })
}

try {
  await main()
} catch (err) {
  failures++
  console.log(`FAIL setup — ${(err as Error).message}`)
} finally {
  await teardown()
}
console.log(failures ? `acceptance: ${failures} failed` : 'acceptance: all criteria passed')
process.exit(failures ? 1 : 0)
