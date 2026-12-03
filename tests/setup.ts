/**
 * Runs before every test file (vitest `setupFiles`). Tests must never touch the
 * operator's real data or tmux server, so each test file gets its own temp
 * SPINFLIP_HOME and its own tmux socket name. Afterwards the temp home is
 * deleted, and the test tmux server (if any test started one) is killed and its
 * socket file removed.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'
import { execFileSync } from 'child_process'
import { afterAll } from 'vitest'

const workerHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-test-home-'))
const socketName = `sf-test-${crypto.randomBytes(4).toString('hex')}`
process.env.SPINFLIP_HOME = workerHome
process.env.SPINFLIP_TMUX_SOCKET = socketName

afterAll(() => {
  try {
    execFileSync('tmux', ['-L', socketName, 'kill-server'], { stdio: 'ignore' })
  } catch {
    // No server was started (or tmux isn't installed).
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  const socketFile = path.join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${uid}`, socketName)
  fs.rmSync(socketFile, { force: true })
  fs.rmSync(workerHome, { recursive: true, force: true })
})
