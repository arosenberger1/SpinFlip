/**
 * Check whether an agent pane is busy before delivering a notice or scheduled prompt.
 *
 * Typing into a pane that is not idle risks two failures:
 *   1. Corrupting a turn the model is in the middle of (e.g. at the seam between
 *      thinking and a tool call).
 *   2. Auto-answering an open interactive prompt with the trailing Enter.
 *
 * SpinFlip decides from the pane itself:
 *   - BUSY fast path: recent terminal OUTPUT tracked by the PTY bridge
 *     (`sessionActivity`). Only populated while a browser is attached, so a
 *     "busy" reading is trustworthy but an "idle" reading is not.
 *   - Client-independent probe: `tmux capture-pane` looking for a live busy
 *     footer for the provider, plus a 2-snapshot diff for live output.
 *
 * Open permission/question prompts are detected separately, from each provider's
 * `blockingPromptPatterns` (lib/providers), by lib/notify.ts.
 */

import { sessionActivity } from '@lib/state'
import { tmux } from '@lib/tmux'
import { paneShowsTurnRunning, type ProgramKind } from '@lib/tmux-submit'

// Seconds of no terminal output after which the pane is considered idle.
export const TERMINAL_IDLE_SECONDS = 3

/**
 * True when the agent's terminal has produced no TRACKED output for at least
 * TERMINAL_IDLE_SECONDS. Absent activity (never tracked) is treated as idle.
 *
 * IMPORTANT: `sessionActivity` is only updated while a browser client streams
 * the pane (the PTY bridge's onData). So a `false` here
 * (BUSY) is reliable, but a `true` here (idle) is NOT trustworthy for an
 * UNWATCHED pane — it reads idle even mid-generation. Use this only as the
 * fast-path POSITIVE for busy; confirm an apparent-idle verdict with
 * `isPaneBusy()`'s client-independent capture-pane probe before injecting.
 */
export function isTerminalIdle(sessionName: string, now: number = Date.now()): boolean {
  const last = sessionActivity.get(sessionName)
  if (last === undefined) return true
  return (now - last) / 1000 > TERMINAL_IDLE_SECONDS
}

// ---------------------------------------------------------------------------
// Client-independent busy probe
// ---------------------------------------------------------------------------

/** Interval between the two capture-pane snapshots used to detect live output. */
const PANE_PROBE_INTERVAL_MS = 400

/** Normalize pane text so trailing-whitespace padding doesn't read as a diff. */
function normalizePane(content: string): string {
  return content
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .join('\n')
    .trim()
}

/**
 * Capture an agent's tmux pane WITHOUT a dashboard client. Returns null when the
 * pane can't be captured (no such session, tmux missing, or timeout). A null
 * result yields no busy signal.
 */
async function tmuxCapturePane(sessionName: string): Promise<string | null> {
  try {
    return await tmux(['capture-pane', '-p', '-t', `=${sessionName}:`], { timeoutMs: 2000 })
  } catch {
    return null
  }
}

export interface PaneProbe {
  capturePane: (sessionName: string) => Promise<string | null>
  sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const defaultProbe: PaneProbe = { capturePane: tmuxCapturePane }

/**
 * Client-independent busy check. Closes the unwatched-pane blind spot of
 * `isTerminalIdle` so an unwatched mid-generation agent is no longer
 * mistaken for idle.
 *
 *   1. Fast path — if tracked output is recent (`!isTerminalIdle`), the pane is
 *      BUSY for certain (a watched pane); short-circuit. (We trust only the
 *      positive; an absent/idle activity reading is the untrustworthy case.)
 *   2. Apparent-idle — capture the pane with no client and decide:
 *        - running-turn line present                        -> BUSY
 *        - two snapshots ~400ms apart that differ            -> BUSY (live output)
 *        - otherwise                                         -> idle
 *      A non-capturable pane (null) yields not-busy.
 */
export async function isPaneBusy(sessionName: string, program: ProgramKind, now: number = Date.now(), probe: PaneProbe = defaultProbe): Promise<boolean> {
  if (!isTerminalIdle(sessionName, now)) return true

  const snap1 = await probe.capturePane(sessionName)
  if (snap1 == null) return false
  if (paneShowsTurnRunning(program, snap1)) return true

  const sleep = probe.sleep ?? defaultSleep
  await sleep(PANE_PROBE_INTERVAL_MS)

  const snap2 = await probe.capturePane(sessionName)
  if (snap2 == null) return false
  if (paneShowsTurnRunning(program, snap2)) return true

  return normalizePane(snap1) !== normalizePane(snap2)
}
