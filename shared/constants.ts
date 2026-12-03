/** Limits shared by the server and the web UI. */
import type { AgentStatus } from './types'

/** Most agents a team may have. */
export const MAX_TEAM_SIZE = 8

/**
 * Pre-filled start prompt for new agents. It doesn't stop a rogue
 * agent, but it keeps well-meaning agents from taking shortcuts. Variables are
 * filled in by `renderStartPrompt` at wake. One line on purpose: how a typed
 * newline behaves (soft break or submit) differs between provider CLIs.
 */
export const DEFAULT_START_PROMPT = [
  'You are ${agentName}, a member of the ${teams} team(s), working in ${workingDirectory}.',
  'Talk to your teammates and the human only through the `spinflip` command',
  '(run `spinflip help`). Check `spinflip inbox --unread` now, and whenever a',
  '[MESSAGE] line appears, read it with `spinflip read <id>`.',
  'When you finish a task, report to your lead with `spinflip send`, and send',
  'questions for the human with `spinflip send human "<subject>" "<body>"`.',
  "Rules: never send as another agent, never read other agents' tokens or",
  "environment, and never type into another agent's terminal (tmux send-keys).",
].join(' ')

/** Statuses where the agent has a tmux session (so it can be hibernated or viewed). */
export const HAS_SESSION: AgentStatus[] = ['online', 'waking', 'needs-attention', 'exited', 'orphaned']

/** Weekdays in display and storage order (scheduled tasks). */
export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const

/** Longest scheduled-task prompt, in characters. */
export const MAX_SCHEDULE_PROMPT_CHARS = 16_000

/** Longest scheduled-task name, in characters. */
export const MAX_SCHEDULE_NAME_CHARS = 64

// Memory and context thresholds
export const THRESHOLD_ACTIONS = ['compact', 'restart', 'hibernate'] as const
export const MIN_THRESHOLD_PCT = 10
export const MAX_THRESHOLD_PCT = 90
export const DEFAULT_SETTINGS = {
  memory: true,
  // Off by default: upgrading never starts automatic restarts.
  contextThreshold: { enabled: false, thresholdPct: 75, action: 'restart' as const },
  checkpointTimeoutMin: 5,
  checkpointsKept: 20,
}
export const CHECKPOINT_TIMEOUT_RANGE = [1, 60] as const
export const CHECKPOINTS_KEPT_RANGE = [1, 200] as const
/** A checkpoint's `##` sections, in this order. */
export const CHECKPOINT_SECTIONS = [
  'Objective',
  'Progress',
  'Decisions',
  'Failed attempts',
  'Outstanding work',
  'Files',
  'Resume instructions',
  'Keep',
] as const
export const MAX_CHECKPOINT_CHARS = 16_000
/** A member's free-text role label. */
export const MAX_ROLE_CHARS = 32
