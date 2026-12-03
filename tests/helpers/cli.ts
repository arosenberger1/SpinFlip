/** Run the agent-side `spinflip` CLI from tests. */
import path from 'path'
import { spawn } from 'child_process'
import { getConfig } from '@lib/config'

export const CLI = path.join(getConfig().repoRoot, 'bin', 'spinflip.mjs')

/**
 * Run the CLI with exactly the given SPINFLIP_* variables (none inherited).
 * Asynchronous on purpose: the server under test runs in THIS process, so a
 * synchronous spawn would block it and the CLI's request would never be answered.
 */
export function cli(args: string[], env: Record<string, string> = {}, input?: string): Promise<{ code: number | null; out: string; err: string }> {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('SPINFLIP_')))
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...base, ...env } })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`spinflip ${args.join(' ')} timed out`))
    }, 10_000)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, out, err })
    })
    child.stdin.end(input ?? '')
  })
}
