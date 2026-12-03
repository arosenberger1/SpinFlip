#!/usr/bin/env node
/**
 * `yarn dev`: run the server (tsx watch, :1420) and the Vite dev server (:5173)
 * together, prefixing each line of output, and stop both on Ctrl-C.
 * Open the login URL the server prints, then use http://127.0.0.1:5173.
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const bin = (name) => path.join(root, 'node_modules', '.bin', name)

const procs = [
  { name: 'server', color: '\x1b[36m', cmd: bin('tsx'), args: ['watch', '--clear-screen=false', 'server/index.ts'] },
  { name: 'web', color: '\x1b[35m', cmd: bin('vite'), args: [] },
]

const children = []
let stopping = false

function prefixLines(prefix, stream, out) {
  let buf = ''
  stream.on('data', (chunk) => {
    buf += chunk.toString()
    const lines = buf.split('\n')
    buf = lines.pop() ?? ''
    for (const line of lines) out.write(`${prefix} ${line}\n`)
  })
  stream.on('end', () => {
    if (buf) out.write(`${prefix} ${buf}\n`)
  })
}

function stopAll(code) {
  if (stopping) return
  stopping = true
  for (const child of children) {
    if (child.exitCode === null) child.kill('SIGTERM')
  }
  setTimeout(() => process.exit(code), 3000).unref()
}

for (const p of procs) {
  const child = spawn(p.cmd, p.args, { cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] })
  const prefix = `${p.color}[${p.name}]\x1b[0m`
  prefixLines(prefix, child.stdout, process.stdout)
  prefixLines(prefix, child.stderr, process.stderr)
  child.on('exit', (code, signal) => {
    if (!stopping) {
      console.error(`${prefix} exited (${code ?? signal}); stopping the others`)
      stopAll(code ?? 1)
    } else if (children.every((c) => c.exitCode !== null || c.signalCode !== null)) {
      process.exit(0)
    }
  })
  children.push(child)
}

process.on('SIGINT', () => stopAll(0))
process.on('SIGTERM', () => stopAll(0))
