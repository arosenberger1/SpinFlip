import fs from 'fs'
import { quoteArg } from '@lib/shell'

const IMMEDIATE_LAUNCH_WINDOW_MS = 1200

/** Reuse one sentinel per session and discard any exit written after the prior probe. */
export function prepareLaunchExitStatusFile(exitStatusFile: string): void {
  try {
    fs.unlinkSync(exitStatusFile)
  } catch {
    /* absent is the normal case */
  }
}

/** Record only a non-zero exit; a slow, live harness never reaches the write. */
export function guardLaunchCommand(command: string, exitStatusFile: string): string {
  const file = quoteArg(exitStatusFile)
  return `${command} ; __sf_launch_status=$?; ` + `if [ $__sf_launch_status -ne 0 ]; then printf '%s' $__sf_launch_status > ${file}; fi`
}

export async function detectImmediateLaunchFailure(exitStatusFile: string, waitMs = IMMEDIATE_LAUNCH_WINDOW_MS): Promise<number | null> {
  await new Promise((resolve) => setTimeout(resolve, waitMs))
  try {
    const exitCode = Number.parseInt(fs.readFileSync(exitStatusFile, 'utf8').trim(), 10)
    return Number.isInteger(exitCode) && exitCode !== 0 ? exitCode : null
  } catch {
    return null
  } finally {
    try {
      fs.unlinkSync(exitStatusFile)
    } catch {
      /* absent/already removed */
    }
  }
}
