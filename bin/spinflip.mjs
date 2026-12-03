#!/usr/bin/env node
// spinflip — the agent-side command for SpinFlip.
// Plain Node ESM, no dependencies, no repo imports. Works only inside a
// session SpinFlip started: it needs SPINFLIP_TOKEN and SPINFLIP_URL.
//
// There is deliberately NO --from option: the server sets the sender from the token.

import { readFileSync } from 'node:fs'

const HELP = `Usage: spinflip <command> [options]

Commands:
  whoami                              Who you are, your team and your role
  send <to> <subject> <body|->        Send a message (to: agent name, team:<name> or human; - reads the body from stdin)
  inbox [--unread] [--limit N] [--more <cursor>]
                                      List messages (subjects only)
  read <id>                           Show a message (marks it read)
  reply <id> <body|->                 Reply to a message
  wake <agent> [--dir <path>]         Wake an agent (optionally in another directory for this session)
  hibernate <agent> [--no-summary]    Hibernate an agent; with memory on it saves a checkpoint first
                                      (--no-summary hibernates straight away)
  restart <agent>                     Restart an agent in a fresh session
  team <name>                         Show a team, its members' roles and status
  brief                               Print your latest checkpoint and unread count
  memory save [--checkpoint <id>] [--file <path>]
                                      Save a checkpoint of your work (reads stdin without --file);
                                      --checkpoint answers a [SPINFLIP CHECKPOINT <id>] request
  memory show                         The same as brief
  help                                Show this help

Options:
  --json                              Print the raw JSON response

Checkpoints are Markdown with these ## sections, in this order (a section may say "None"):
  ## Objective            what you are working on and why
  ## Progress             what is done
  ## Decisions            decisions made, with their reasons
  ## Failed attempts      what didn't work, so it isn't tried again
  ## Outstanding work     what is left, in order
  ## Files                files and artifacts that matter
  ## Resume instructions  how the next session should pick up
  ## Keep                 lessons to carry forward; copy the previous checkpoint's Keep section in
At most 16,000 characters, and no keys, tokens or passwords.`

class UsageError extends Error {}

function parseArgs(argv) {
  const flags = { json: false, unread: false, noSummary: false }
  const positional = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--from' || a.startsWith('--from=')) {
      throw new UsageError('there is no --from option: SpinFlip sets the sender from your session')
    }
    if (a === '--json') flags.json = true
    else if (a === '--unread') flags.unread = true
    else if (a === '--no-summary') flags.noSummary = true
    else if (a === '--limit' || a === '--more' || a === '--dir' || a === '--file' || a === '--checkpoint') {
      const v = argv[++i]
      if (v === undefined) throw new UsageError(`${a} needs a value`)
      flags[a.slice(2)] = v
    } else if (a === '-h' || a === '--help') positional.unshift('help')
    else if (a.startsWith('--')) throw new UsageError(`unknown option ${a}`)
    else positional.push(a)
  }
  return { flags, positional }
}

function need(positional, n, usage) {
  if (positional.length < n + 1) throw new UsageError(`usage: spinflip ${usage}`)
}

function bodyArg(value) {
  return value === '-' ? readFileSync(0, 'utf8') : value
}

/** --file <path>, or stdin. */
function textInput(flags) {
  return readFileSync(flags.file ?? 0, 'utf8')
}

const enc = encodeURIComponent

class ApiError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`)
  }
}

async function api(method, path, body) {
  const base = process.env.SPINFLIP_URL.replace(/\/+$/, '')
  const res = await fetch(base + path, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.SPINFLIP_TOKEN}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let data
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    data = { error: { code: 'bad_response', message: text.slice(0, 200) } }
  }
  if (!res.ok) {
    const e = data && data.error ? data.error : { code: `http_${res.status}`, message: res.statusText }
    throw new ApiError(e.code, e.message)
  }
  return data
}

const when = (iso) => (iso ? iso.replace('T', ' ').slice(0, 16) : '')

const print = {
  whoami: (d) =>
    `${d.name} (${d.kind})${d.team ? ` — team: ${d.team}${d.role ? `, role: ${d.role}` : ''}` : d.teams?.length ? ` — teams: ${d.teams.join(', ')}` : ''}`,
  send: (d) => `sent ${d.ids.length} message${d.ids.length === 1 ? '' : 's'}: ${d.ids.join(' ')}`,
  inbox: (d) => {
    const lines = d.items.map((m) => `${m.readAt ? ' ' : '●'} ${when(m.createdAt)}  ${m.from.padEnd(16)} ${m.subject}  [${m.id}]`)
    if (!lines.length) lines.push('(no messages)')
    if (d.nextCursor) lines.push(`more: spinflip inbox --more ${d.nextCursor}`)
    return lines.join('\n')
  },
  read: (m) =>
    [
      `From:    ${m.from}`,
      `To:      ${m.to}${m.viaTeam ? ` (via team:${m.viaTeam})` : ''}`,
      `Subject: ${m.subject}`,
      `Date:    ${when(m.createdAt)}`,
      `Id:      ${m.id}${m.inReplyTo ? `  (reply to ${m.inReplyTo})` : ''}`,
      '',
      m.body,
    ].join('\n'),
  saved: (d) => `saved checkpoint ${d.checkpointId}`,
  lifecycle: (d) =>
    d.checkpointRequested
      ? `checkpoint requested; ${d.agent} hibernates after saving`
      : `${d.agent}: ${d.status}${d.alreadyRunning ? ' (already running)' : ''}`,
  team: (t) => {
    const lead = t.members.find((m) => m.id === t.leadAgentId)
    return [
      `${t.name}${t.description ? ` — ${t.description}` : ''}`,
      ...(lead ? [`lead: ${lead.name}`] : []),
      ...t.members.map((m) => {
        // A role column only when some member has a role, as wide as the longest.
        const width = Math.max(0, ...t.members.map((x) => (t.roles?.[x.id] ?? '').length))
        const role = width ? `${(t.roles?.[m.id] ?? '').padEnd(width)} ` : ''
        return `  ${m.name.padEnd(20)} ${role}${m.status.padEnd(16)} ${m.provider}${m.model ? ` (${m.model})` : ''}`
      }),
    ].join('\n')
  },
}

async function run(argv) {
  const { flags, positional } = parseArgs(argv)
  const cmd = positional[0] ?? 'help'
  if (cmd === 'help') return HELP
  if (!process.env.SPINFLIP_TOKEN || !process.env.SPINFLIP_URL) {
    const e = new UsageError('spinflip: not inside a SpinFlip agent session')
    e.bare = true
    throw e
  }
  const out = (fmt, data) => (flags.json ? JSON.stringify(data, null, 2) : fmt(data))

  switch (cmd) {
    case 'brief':
      return out((d) => d.text, await api('GET', '/api/brief'))
    case 'whoami':
      return out(print.whoami, await api('GET', '/api/whoami'))
    case 'send': {
      need(positional, 3, 'send <to> <subject> <body|->')
      const [, to, subject, body] = positional
      return out(print.send, await api('POST', '/api/messages', { to, subject, body: bodyArg(body) }))
    }
    case 'inbox': {
      const q = new URLSearchParams()
      if (flags.unread) q.set('unread', '1')
      if (flags.limit) q.set('limit', flags.limit)
      if (flags.more) q.set('cursor', flags.more)
      const qs = q.toString()
      return out(print.inbox, await api('GET', `/api/messages/inbox${qs ? `?${qs}` : ''}`))
    }
    case 'read':
      need(positional, 1, 'read <id>')
      return out(print.read, await api('GET', `/api/messages/${enc(positional[1])}`))
    case 'reply':
      need(positional, 2, 'reply <id> <body|->')
      return out(print.send, await api('POST', `/api/messages/${enc(positional[1])}/reply`, { body: bodyArg(positional[2]) }))
    case 'wake':
      need(positional, 1, 'wake <agent> [--dir <path>]')
      return out(print.lifecycle, await api('POST', `/api/agents/${enc(positional[1])}/wake`, flags.dir ? { workingDirectory: flags.dir } : {}))
    case 'hibernate':
      need(positional, 1, 'hibernate <agent> [--no-summary]')
      return out(print.lifecycle, await api('POST', `/api/agents/${enc(positional[1])}/hibernate`, flags.noSummary ? { summary: false } : {}))
    case 'restart':
      need(positional, 1, 'restart <agent>')
      return out(print.lifecycle, await api('POST', `/api/agents/${enc(positional[1])}/restart`, {}))
    case 'team':
      need(positional, 1, 'team <name>')
      return out(print.team, await api('GET', `/api/teams/${enc(positional[1])}`))
    case 'memory': {
      const sub = positional[1]
      if (sub === 'save') {
        const body = { text: textInput(flags), ...(flags.checkpoint ? { checkpointId: flags.checkpoint } : {}) }
        return out(print.saved, await api('POST', '/api/memory/checkpoints', body))
      }
      if (sub === 'show') return out((d) => d.text, await api('GET', '/api/brief'))
      throw new UsageError('usage: spinflip memory save [--file <path>] | spinflip memory show')
    }
    default:
      throw new UsageError(`unknown command ${cmd}; run spinflip help`)
  }
}

try {
  const text = await run(process.argv.slice(2))
  if (text) process.stdout.write(text.endsWith('\n') ? text : `${text}\n`)
} catch (err) {
  if (err instanceof UsageError) {
    process.stderr.write(err.bare ? `${err.message}\n` : `spinflip: ${err.message}\n`)
    process.exit(2)
  }
  if (err instanceof ApiError) {
    process.stderr.write(`${err.message}\n`)
    process.exit(1)
  }
  process.stderr.write(`spinflip: ${err && err.message ? err.message : err}\n`)
  process.exit(1)
}
