#!/usr/bin/env node
// A stand-in agent CLI for SpinFlip's tests. Plain Node, no repo imports.
//
//   › <line>      echoes `received: <line>`
//   › !<command>  runs <command> in a shell and prints its output
//   › !prompt     shows a fake permission prompt and waits for 1 or 2
//   › /busy-until <file>
//                 "works" (a new output line every 150 ms, composer still open,
//                 like a real CLI mid-turn) until <file> exists; a line typed
//                 meanwhile echoes as `received while busy: <line>`
//   › /exit       quits
//   › /context <pct>
//                 reports <pct>% context use to SpinFlip, as a status line would
//   › /compact    reports a third of the last context use and prints `compacted`
//   › [SPINFLIP CHECKPOINT <id>] ...
//                 answers a checkpoint request by running
//                 `spinflip memory save --checkpoint <id>`. The file
//                 `.fake-checkpoint` in the working directory picks how:
//                 valid (default), invalid, none (never answers) or retry
//                 (an invalid save, then a valid one).
import fs from 'node:fs'
import readline from 'node:readline'
import { execSync } from 'node:child_process'

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true })
let awaitingChoice = false
let busy = null // the interval while /busy-until runs

/** Print a line above the composer, keeping what's typed in it. */
function above(text) {
  readline.clearLine(process.stdout, 0)
  readline.cursorTo(process.stdout, 0)
  process.stdout.write(`${text}\n`)
  rl.prompt(true)
}

function busyUntil(file) {
  let n = 0
  busy = setInterval(() => {
    if (fs.existsSync(file)) {
      clearInterval(busy)
      busy = null
      above('busy-done')
      return
    }
    above(`working ${++n}`)
  }, 150)
}

const SECTIONS = ['Objective', 'Progress', 'Decisions', 'Failed attempts', 'Outstanding work', 'Files', 'Resume instructions', 'Keep']
const VALID = SECTIONS.map((s) => `## ${s}\n${s === 'Objective' ? 'Fake work for the tests.' : 'None'}\n`).join('\n')

function save(id, text) {
  try {
    const out = execSync(`spinflip memory save --checkpoint ${id}`, { input: text, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
    above(`checkpoint: ${out.trim()}`)
    return true
  } catch (err) {
    above(`checkpoint failed: ${(err.stderr ?? '').trim()}`)
    return false
  }
}

function answerCheckpoint(id) {
  let mode = 'valid'
  try {
    mode = fs.readFileSync('.fake-checkpoint', 'utf8').trim() || 'valid'
  } catch {
    // default
  }
  above(`checkpoint requested: ${id} (${mode})`)
  if (mode === 'none') return
  setTimeout(() => {
    if (mode === 'invalid') {
      save(id, '## Objective\nincomplete')
      save(id, '## Objective\nstill incomplete')
    } else if (mode === 'retry') {
      save(id, '## Objective\nincomplete')
      save(id, VALID)
    } else {
      save(id, VALID)
    }
  }, 200)
}

let contextPct = 0

/** POST /api/status with the session's token, as bin/spinflip-statusline.mjs does. */
async function report(pct) {
  contextPct = pct
  if (!process.env.SPINFLIP_URL || !process.env.SPINFLIP_TOKEN) return
  try {
    await fetch(`${process.env.SPINFLIP_URL.replace(/\/+$/, '')}/api/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.SPINFLIP_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'fake-model', contextPct: pct, contextSize: 200000 }),
    })
  } catch {
    // The server may be gone; a status line never fails the CLI.
  }
}

function composer() {
  rl.setPrompt('› ')
  rl.prompt()
}

process.stdout.write('fake-agent ready\n')
composer()

rl.on('line', (raw) => {
  const line = raw.trim()
  if (awaitingChoice) {
    if (line === '1' || line === '2') {
      awaitingChoice = false
      process.stdout.write(`chose: ${line === '1' ? 'yes' : 'no'}\n`)
      composer()
    } else {
      rl.prompt()
    }
    return
  }
  if (busy) {
    if (line) above(`received while busy: ${line}`)
    return
  }
  const checkpoint = /^\[SPINFLIP CHECKPOINT (chk-[0-9a-f]{12})\]/.exec(line)
  if (checkpoint) {
    process.stdout.write(`received: ${line}\n`)
    answerCheckpoint(checkpoint[1])
    composer()
    return
  }
  if (line.startsWith('/busy-until ')) {
    busyUntil(line.slice('/busy-until '.length).trim())
    composer()
    return
  }
  if (line === '/exit') {
    rl.close()
    return
  }
  if (line.startsWith('/context ')) {
    const pct = Number(line.slice('/context '.length))
    void report(pct).then(() => above(`context: ${pct}%`))
    composer()
    return
  }
  if (line === '/compact') {
    const pct = Math.round(contextPct / 3)
    void report(pct).then(() => above(`compacted (context ${pct}%)`))
    composer()
    return
  }
  if (line === '!prompt') {
    awaitingChoice = true
    process.stdout.write('Allow this action? [1] Yes [2] No\n')
    rl.setPrompt('choice: ')
    rl.prompt()
    return
  }
  if (line.startsWith('!')) {
    try {
      process.stdout.write(execSync(line.slice(1), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
    } catch (err) {
      process.stdout.write(`command failed: ${err.status ?? ''}\n${err.stdout ?? ''}${err.stderr ?? ''}`)
    }
  } else if (line) {
    process.stdout.write(`received: ${line}\n`)
  }
  composer()
})

rl.on('close', () => process.exit(0))
