import os from 'os'
import path from 'path'
import { promises as fs } from 'fs'
import { randomUUID } from 'crypto'
import { exec } from 'child_process'
import { promisify } from 'util'
import { describe, expect, it } from 'vitest'
import { detectImmediateLaunchFailure, guardLaunchCommand, prepareLaunchExitStatusFile } from '@lib/launch-exit-guard'

const execAsync = promisify(exec)

describe('launch exit guard', () => {
  it('clears the stable per-session sentinel before a retry', async () => {
    const sentinel = path.join(os.tmpdir(), `sf-launch-stale-${randomUUID()}.exit`)
    await fs.writeFile(sentinel, '132')

    prepareLaunchExitStatusFile(sentinel)

    await expect(fs.access(sentinel)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('captures a fake harness that exits 1 immediately', async () => {
    const sentinel = path.join(os.tmpdir(), `sf-launch-exit-${process.pid}-${Date.now()}`)
    await execAsync(guardLaunchCommand("sh -c 'exit 1'", sentinel))
    await expect(detectImmediateLaunchFailure(sentinel, 0)).resolves.toBe(1)
  })

  it('does not fail a fake harness that is still alive inside the probe window', async () => {
    const sentinel = path.join(os.tmpdir(), `sf-launch-alive-${process.pid}-${Date.now()}`)
    const running = execAsync(guardLaunchCommand('sleep 0.2', sentinel))
    await expect(detectImmediateLaunchFailure(sentinel, 25)).resolves.toBeNull()
    await running
  })
})
