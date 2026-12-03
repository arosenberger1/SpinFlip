/**
 * Terminal notifications: when a message reaches an online agent,
 * type one line into its pane and submit it:
 *
 *   [MESSAGE] From: alice — Build is green — run: spinflip read <id>
 *
 * Safety (there are no CLI hooks to ask): a notice plus Enter typed into an open
 * permission prompt could APPROVE it, and Codex options answer to single keys.
 * Check for blocking prompts before every keystroke and check for a running
 * turn before clearing or typing into the composer (guarded transport below). Deferred
 * notices are retried every 5 s and dropped after 10 minutes; the message
 * itself always stays in the inbox. Hibernated agents get no notice at all. An
 * agent at `needs-attention` gets its notices queued but not typed: they go out
 * once it is online again (the reconciler sees its start prompt was submitted by
 * hand), or are dropped after the same 10 minutes.
 *
 * Scheduled-task prompts go through the same per-agent
 * queue and worker, so a prompt and a notice never interleave in the composer.
 * A prompt keeps its line breaks (Claude, Codex and Cursor all take a typed
 * newline as a soft break; checked live 2026-11-25) and settles with an
 * outcome: delivered, skipped (still blocked at its deadline), failed (such
 * as an offline agent), or unconfirmed after Enter.
 *
 * Checkpoint requests add two things: a **priority**
 * item goes ahead of every other queued item, and an agent's queue can be
 * **held**, in which case only priority items are delivered and the rest stay
 * queued until it's released. A queued item can be cancelled through an
 * AbortSignal.
 */
import { getAgent } from '@lib/agents'
import { getStatus, logSubmit } from '@lib/lifecycle'
import { getProvider, paneHasBlockingPrompt, type ProviderAdapter } from '@lib/providers'
import { makeHostTransport, getRuntime } from '@lib/agent-runtime'
import { isPaneBusy } from '@lib/inject-readiness'
import { paneShowsTurnRunning, submitWithConfirm, type Transport } from '@lib/tmux-submit'
import { currentSessionId } from '@lib/tokens'

export const NOTIFY_MAX_CHARS = 200

let retryMs = 5000
let maxAgeMs = 10 * 60 * 1000
const SUBMIT_DEADLINE_MS = 8000
/** A whole prompt can take a while to paste and paint (same budget as a start prompt). */
const PROMPT_SUBMIT_DEADLINE_MS = 20_000
/** How long a scheduled prompt waits for an idle, unblocked agent. */
export const PROMPT_DEADLINE_MS = 30 * 60 * 1000

export interface NotifyMessage {
  id: string
  from: string
  subject: string
}

export interface PromptOutcome {
  outcome: 'delivered' | 'skipped' | 'failed' | 'unconfirmed'
  reason?: string
}

type Defer = 'busy' | 'prompt' | 'unconfirmed' | 'attention'

interface Pending {
  /** Exactly what is typed (already cleaned). */
  text: string
  queuedAt: number
  /** Give up after this time (notices: maxAgeMs after queueing). */
  deadlineAt: number
  submitDeadlineMs: number
  /** Set for scheduled prompts: called once with the outcome. Notices have none. */
  settle?: (r: PromptOutcome) => void
  /** Why the last attempt was deferred, for the skip reason. */
  lastDefer?: Defer
  /** Goes ahead of non-priority items, and is delivered while the queue is held. */
  priority?: boolean
}

const queues = new Map<string, Pending[]>()
/** Agents whose non-priority items wait (a checkpoint request is open). */
const held = new Set<string>()
const workers = new Map<string, Promise<void>>()
const timers = new Map<NodeJS.Timeout, () => void>()

const ESC_SEQUENCES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\|.)/g
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f]/g

/** Make text safe to type: no escape sequences or control characters, single spaces, at most `max` chars. */
export function cleanTerminalText(text: string, max = NOTIFY_MAX_CHARS): string {
  return String(text).replace(ESC_SEQUENCES, ' ').replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

/**
 * Make a scheduled prompt safe to type while keeping its line breaks: escape
 * sequences and control characters other than newline and tab are removed,
 * CRLF becomes LF, and outer whitespace is trimmed.
 */
export function cleanPromptText(text: string): string {
  return String(text)
    .replace(/\r\n?/g, '\n')
    .replace(ESC_SEQUENCES, ' ')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ' ')
    .trim()
}

/** The notification line. The subject is shortened first, so the id is never cut off. */
export function notificationLine(msg: NotifyMessage): string {
  const from = cleanTerminalText(msg.from, 40)
  const id = cleanTerminalText(msg.id, 64)
  const fixed = `[MESSAGE] From: ${from} —  — run: spinflip read ${id}`
  const subject = cleanTerminalText(msg.subject, Math.max(0, NOTIFY_MAX_CHARS - fixed.length))
  return cleanTerminalText(`[MESSAGE] From: ${from} — ${subject} — run: spinflip read ${id}`)
}

class PromptOpenError extends Error {
  constructor() {
    super('a blocking prompt is open')
  }
}

class PaneBusyError extends Error {
  constructor() {
    super('the pane started a turn before delivery')
  }
}

class SessionChangedError extends Error {
  constructor() {
    super('the agent is no longer online in the session the delivery started in')
  }
}

/**
 * A transport that refuses clear and paste while a turn is running. It refuses
 * every keystroke while the pane shows a blocking prompt,
 * or once the agent has left the session the delivery started in (it exited, is
 * being restarted, or is online again in a NEW session). Without that, a submit
 * still retrying after the CLI quit kept typing into the shell, and its clearing
 * keys could reach a new session of the same name and wipe its launch line.
 */
function guardedTransport(name: string, adapter: ProviderAdapter, agentId: string, sessionId: string): Transport {
  const inner = makeHostTransport(name)
  const check = async (beforeClearOrType: boolean) => {
    if (getStatus(agentId) !== 'online' || currentSessionId(agentId) !== sessionId) throw new SessionChangedError()
    const pane = await inner.capturePane()
    if (paneHasBlockingPrompt(adapter, pane)) throw new PromptOpenError()
    // Only use provider evidence here. Our own typing changes the screen and PTY activity.
    if (beforeClearOrType && paneShowsTurnRunning(adapter.programKind, pane)) throw new PaneBusyError()
  }
  return {
    targetLabel: inner.targetLabel,
    capturePane: inner.capturePane,
    sendText: async (keys) => {
      await check(true)
      await inner.sendText(keys)
    },
    sendKey: async (key) => {
      await check(key === 'C-u')
      await inner.sendKey(key)
    },
  }
}

type Attempt = 'delivered' | 'drop' | 'unconfirmed-submit' | { defer: Defer }

async function attempt(agentName: string, item: Pending): Promise<Attempt> {
  const agent = getAgent(agentName)
  if (!agent) return 'drop'
  const current = getStatus(agent.id)
  if (current === 'needs-attention') return { defer: 'attention' } // held until it's online again
  if (current !== 'online') return 'drop'
  let adapter: ProviderAdapter
  try {
    adapter = getProvider(agent.provider)
  } catch {
    return 'drop'
  }
  const sessionId = currentSessionId(agent.id)
  // No token: it is being hibernated or is about to be marked orphaned; the next attempt sees which.
  if (!sessionId) return { defer: 'unconfirmed' }
  const pane = await getRuntime().capturePane(agentName)
  if (paneHasBlockingPrompt(adapter, pane)) return { defer: 'prompt' }
  if (await isPaneBusy(agentName, adapter.programKind)) return { defer: 'busy' }
  try {
    const outcome = await submitWithConfirm(guardedTransport(agentName, adapter, agent.id, sessionId), item.text, {
      program: adapter.programKind,
      deadlineMs: item.submitDeadlineMs,
      log: logSubmit,
    })
    if (outcome === 'confirmed') return 'delivered'
    if (outcome === 'unconfirmed') return 'unconfirmed-submit'
    return { defer: 'unconfirmed' }
  } catch (err) {
    if (err instanceof PromptOpenError) return { defer: 'prompt' }
    if (err instanceof PaneBusyError) return { defer: 'busy' }
    if (err instanceof SessionChangedError) return { defer: 'unconfirmed' } // the next attempt re-checks the agent
    throw err
  }
}

const SKIP_REASONS = {
  busy: 'the agent was still busy',
  prompt: 'a permission or question prompt was still open',
  unconfirmed: 'the prompt could not be confirmed as submitted',
  attention: 'the agent still needed attention',
} as const

function skipReason(item: Pending): string {
  const minutes = Math.round((item.deadlineAt - item.queuedAt) / 60_000)
  const why = item.lastDefer ? SKIP_REASONS[item.lastDefer] : 'it was not delivered'
  return `${why} after ${minutes} minute${minutes === 1 ? '' : 's'}`
}

function notOnlineReason(agentName: string): string {
  const agent = getAgent(agentName)
  return agent ? `${agentName} is no longer online (${getStatus(agent.id)})` : `${agentName} no longer exists`
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(() => {
      timers.delete(t)
      resolve()
    }, ms)
    t.unref()
    timers.set(t, resolve)
  })

/** The item to deliver next: the first one, or while held the first priority one. */
function nextItem(agentName: string, queue: Pending[]): Pending | undefined {
  return held.has(agentName) ? queue.find((i) => i.priority) : queue[0]
}

function removeItem(queue: Pending[], item: Pending): void {
  const i = queue.indexOf(item)
  if (i >= 0) queue.splice(i, 1)
}

/** Deliver one agent's queue (notices and prompts) in order, deferring and retrying as needed. */
async function work(agentName: string): Promise<void> {
  const queue = queues.get(agentName)
  while (queue && queue.length) {
    const next = nextItem(agentName, queue)
    if (!next) break // held: the rest waits for release()
    if (Date.now() > next.deadlineAt) {
      removeItem(queue, next)
      next.settle?.({ outcome: 'skipped', reason: skipReason(next) })
      continue
    }
    let result: Attempt
    try {
      result = await attempt(agentName, next)
    } catch (err) {
      console.error(`[notify] delivery to ${agentName} failed:`, err)
      result = { defer: 'unconfirmed' }
    }
    if (typeof result === 'object') {
      next.lastDefer = result.defer
      await sleep(retryMs)
      if (queues.get(agentName) !== queue) return // reset while we waited
      continue
    }
    if (!queue.includes(next)) continue // cancelled while it was being tried
    if (result === 'drop') {
      // Not online: no notices are kept, and every waiting prompt fails.
      const reason = notOnlineReason(agentName)
      for (const item of queue.splice(0)) item.settle?.({ outcome: 'failed', reason })
      break
    }
    removeItem(queue, next)
    if (result === 'unconfirmed-submit') {
      next.settle?.({ outcome: 'unconfirmed', reason: 'Enter was sent, but submission could not be confirmed' })
    } else {
      next.settle?.({ outcome: 'delivered' })
    }
  }
  if (queue && queues.get(agentName) === queue && !queue.length) queues.delete(agentName)
}

function startWorker(agentName: string): void {
  if (!workers.has(agentName) && queues.get(agentName)?.length) {
    const w = work(agentName).finally(() => {
      workers.delete(agentName)
      // An item may have arrived (or the hold ended) just as the worker finished.
      if (queues.get(agentName)?.length && nextItem(agentName, queues.get(agentName)!)) startWorker(agentName)
    })
    workers.set(agentName, w)
  }
}

/** Hold an agent's queue: only priority items are delivered until release(). */
export function hold(agentName: string): void {
  held.add(agentName)
}

/** End the hold; queued items are delivered in order. */
export function release(agentName: string): void {
  held.delete(agentName)
  startWorker(agentName)
}

export function isHeld(agentName: string): boolean {
  return held.has(agentName)
}

function enqueue(agentName: string, item: Pending): void {
  let queue = queues.get(agentName)
  if (!queue) {
    queue = []
    queues.set(agentName, queue)
  }
  if (item.priority) {
    const firstOrdinary = queue.findIndex((i) => !i.priority)
    queue.splice(firstOrdinary < 0 ? queue.length : firstOrdinary, 0, item)
  } else {
    queue.push(item)
  }
  startWorker(agentName)
}

/**
 * Queue a notice for `agentName` and start delivering. Fire-and-forget: the
 * message is already stored, so a lost notice loses nothing. Agents that
 * aren't online get no notice (they see the inbox at their next wake), except
 * at needs-attention, where it waits for the agent to be online again.
 */
export function notifyAgent(agentName: string, msg: NotifyMessage): void {
  const agent = getAgent(agentName)
  if (!agent) return
  const current = getStatus(agent.id)
  if (current !== 'online' && current !== 'needs-attention') return
  const now = Date.now()
  enqueue(agentName, { text: notificationLine(msg), queuedAt: now, deadlineAt: now + maxAgeMs, submitDeadlineMs: SUBMIT_DEADLINE_MS })
}

/**
 * Type a scheduled task's prompt into an online agent once it's idle and no
 * blocking prompt is open, behind any notices already queued.
 * Resolves once delivery settles. If Enter was sent but delivery is
 * unconfirmed, callers can still receive a response from the agent.
 */
export function deliverPrompt(
  agentName: string,
  text: string,
  opts: { deadlineMs?: number; priority?: boolean; signal?: AbortSignal } = {},
): Promise<PromptOutcome> {
  const agent = getAgent(agentName)
  if (!agent) return Promise.resolve({ outcome: 'failed', reason: `${agentName} no longer exists` })
  if (getStatus(agent.id) !== 'online') {
    return Promise.resolve({ outcome: 'failed', reason: `${agentName} is not online (${getStatus(agent.id)})` })
  }
  const clean = cleanPromptText(text)
  if (!clean) return Promise.resolve({ outcome: 'failed', reason: 'the prompt is empty' })
  if (opts.signal?.aborted) return Promise.resolve({ outcome: 'skipped', reason: 'cancelled' })
  return new Promise((resolve) => {
    let settled = false
    const now = Date.now()
    const item: Pending = {
      text: clean,
      queuedAt: now,
      deadlineAt: now + (opts.deadlineMs ?? PROMPT_DEADLINE_MS),
      submitDeadlineMs: PROMPT_SUBMIT_DEADLINE_MS,
      priority: opts.priority,
      settle: (r) => {
        if (settled) return
        settled = true
        resolve(r)
      },
    }
    opts.signal?.addEventListener(
      'abort',
      () => {
        const queue = queues.get(agentName)
        if (queue) removeItem(queue, item)
        item.settle?.({ outcome: 'skipped', reason: 'cancelled' })
      },
      { once: true },
    )
    enqueue(agentName, item)
  })
}

/** Notices still waiting, per agent (for tests and diagnostics). */
export function pendingNotifications(agentName: string): number {
  return queues.get(agentName)?.length ?? 0
}

export function setNotifyTimingForTests(opts: { retryMs?: number; maxAgeMs?: number } | null): void {
  retryMs = opts?.retryMs ?? 5000
  maxAgeMs = opts?.maxAgeMs ?? 10 * 60 * 1000
}

/** Drop every queue and pending timer (tests, and server shutdown). Waiting prompts fail. */
export function resetNotifications(): void {
  for (const queue of queues.values()) {
    for (const item of queue) item.settle?.({ outcome: 'failed', reason: 'the server stopped' })
  }
  queues.clear()
  held.clear()
  // Wake any worker that is waiting to retry; it sees its queue is gone and stops.
  for (const [t, resolve] of timers) {
    clearTimeout(t)
    resolve()
  }
  timers.clear()
}
