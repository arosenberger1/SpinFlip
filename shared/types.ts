/**
 * Types shared by the server (server/, lib/) and the web UI (web/).
 * Types only: no runtime code, so web/ can import it safely.
 */

/** Live status of an agent, worked out from its tmux session. */
export type AgentStatus =
  | 'hibernated' // no session
  | 'waking' // wake in progress
  | 'online' // CLI running and accepted its start prompt
  | 'needs-attention' // CLI running but never became ready (e.g. a trust prompt), or its start prompt wasn't confirmed as submitted
  | 'exited' // the CLI exited; the shell is still there
  | 'orphaned' // session survived a server restart; no token, can't send

/** What an online agent is doing, read from its pane. */
export type AgentActivity =
  | 'working' // a turn is running
  | 'waiting' // a permission or question prompt is open
  | 'ready' // idle at its composer

// ---------------------------------------------------------------------------
// Agents and teams
// ---------------------------------------------------------------------------

export type ProviderId = 'claude' | 'codex' | 'cursor' | 'fake'

/** An agent definition, as stored in agents.json. */
// ---------------------------------------------------------------------------
// Memory and context thresholds
// ---------------------------------------------------------------------------

/** What a context threshold does: the CLI's compaction, a restart, or hibernate. */
export type ThresholdAction = 'compact' | 'restart' | 'hibernate'

/** A context threshold. Set globally or on an agent, as a whole. */
export interface ContextThreshold {
  enabled: boolean
  /** Percent of the context window, 10–90. */
  thresholdPct: number
  action: ThresholdAction
}

/** $SPINFLIP_HOME/settings.json; every field but `version` may be left out (defaults apply). */
export interface SettingsFile {
  version: 1
  memory?: boolean
  contextThreshold?: ContextThreshold
  checkpointTimeoutMin?: number
  checkpointsKept?: number
}

/** The global settings with defaults filled in (GET /api/settings). */
export interface Settings {
  memory: boolean
  contextThreshold: ContextThreshold
  /** Minutes to wait for a checkpoint, and for memory to be fetched after a wake. */
  checkpointTimeoutMin: number
  /** Checkpoints kept per agent. */
  checkpointsKept: number
}

export type SettingsPatch = Partial<Settings>

export type SettingSource = 'agent' | 'global'

/** Each agent's effective memory and threshold settings, and where they come from. */
export interface EffectiveContext {
  memory: { enabled: boolean; source: SettingSource }
  threshold: ContextThreshold & {
    source: SettingSource
    /** What happens at the threshold, after fallbacks; null when the threshold is inactive. */
    effectiveAction: ThresholdAction | null
    /** Why the action differs from the setting, or why it's inactive. */
    note?: string
  }
}

/** Why a checkpoint was saved: by the agent's own choice, before hibernate, or at a threshold. */
export type CheckpointReason = 'manual' | 'hibernate' | 'threshold'

/** A checkpoint's header, as SpinFlip writes it. */
export interface CheckpointMeta {
  id: string
  agentId: string
  sessionId: string
  reason: CheckpointReason
  /** Context use when it was saved, if the CLI reported it. */
  contextPct?: number
  createdAt: string
}

export interface Agent {
  id: string
  name: string
  label?: string
  provider: ProviderId
  model?: string
  permissionMode?: string
  cliArgs?: string
  workingDirectory: string
  startPrompt?: string
  avatarFile?: string
  /** Overrides the global memory setting. */
  memory?: boolean
  /** Overrides the global threshold. */
  contextThreshold?: ContextThreshold
  createdAt: string
  updatedAt: string
}

export interface CreateAgentInput {
  name: string
  label?: string
  provider: ProviderId
  model?: string
  permissionMode?: string
  cliArgs?: string
  workingDirectory: string
  startPrompt?: string
  memory?: boolean
  contextThreshold?: ContextThreshold
}

/** Fields that may be changed; `null` clears an optional field. */
export type UpdateAgentInput = Partial<{
  name: string
  label: string | null
  provider: ProviderId
  model: string | null
  permissionMode: string | null
  cliArgs: string | null
  workingDirectory: string
  startPrompt: string | null
  memory: boolean | null
  contextThreshold: ContextThreshold | null
}>

/** A team definition, as stored in teams.json. */
export interface Team {
  id: string
  name: string
  description?: string
  leadAgentId?: string
  agentIds: string[]
  /** Free-text role labels by member id; every key is a member. */
  roles?: Record<string, string>
  createdAt: string
  updatedAt: string
}

export interface CreateTeamInput {
  name: string
  description?: string
  leadAgentId?: string
  agentIds?: string[]
  /** Role labels keyed by member id or name. */
  roles?: Record<string, string>
  /** Move agents that are in another team (one team per agent). */
  move?: boolean
}

export type UpdateTeamInput = Partial<{
  name: string
  description: string | null
  leadAgentId: string | null
  /** The whole member list, saved in the same write as the other fields. */
  agentIds: string[]
  /** Every member's role, keyed by member id or name; replaces the stored roles. Empty labels are dropped. */
  roles: Record<string, string> | null
  /** Move agents that are in another team (one team per agent). */
  move: boolean
}>

/** 409 agent_in_other_team details: every agent that would have to move. */
export interface TeamMove {
  agent: string
  fromTeam: string
}

// ---------------------------------------------------------------------------
// Scheduled tasks
// ---------------------------------------------------------------------------

export type Weekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun'

/** A scheduled task, as stored in schedules.json. */
export interface ScheduledTask {
  id: string
  name: string
  agentId: string
  /** Wall-clock time in `timeZone`, `HH:MM` (24 h). */
  time: string
  /** Days it runs, Monday first; all seven means daily. Never empty. */
  days: Weekday[]
  /** IANA time zone, e.g. `America/Chicago`. */
  timeZone: string
  /** Typed into the agent; replaces the start prompt when the task wakes it. */
  prompt: string
  /** Used only when the task wakes (or restarts) the agent; not saved on the agent. */
  workingDirectory?: string
  /** Active (true) or Disabled (false). */
  enabled: boolean
  createdAt: string
  updatedAt: string
}

export interface CreateScheduledTaskInput {
  name: string
  /** The agent's id or name; stored as the id. */
  agentId: string
  time: string
  days: Weekday[]
  timeZone: string
  prompt: string
  workingDirectory?: string
  enabled?: boolean
}

/** Fields that may be changed; `null` clears `workingDirectory`. */
export type UpdateScheduledTaskInput = Partial<{
  name: string
  agentId: string
  time: string
  days: Weekday[]
  timeZone: string
  prompt: string
  workingDirectory: string | null
  enabled: boolean
}>

export type ScheduleRunTrigger = 'schedule' | 'catch-up' | 'manual'
export type ScheduleRunOutcome = 'pending' | 'delivered' | 'skipped' | 'missed' | 'failed'

/** One run of a scheduled task (schedule_runs table). Times are ISO strings. */
export interface ScheduleRun {
  id: string
  taskId: string
  taskName: string
  agent: string
  trigger: ScheduleRunTrigger
  dueAt: string
  startedAt: string | null
  finishedAt: string | null
  outcome: ScheduleRunOutcome
  reason: string | null
}

/** A scheduled task as the API returns it. */
export interface ScheduledTaskView extends ScheduledTask {
  /** The agent's current name, or null if the agent is gone (a hand-edited file). */
  agentName: string | null
  /** The next scheduled run (ISO), or null while the task is Disabled. */
  nextRunAt: string | null
  lastRun: ScheduleRun | null
  /** A run is in progress (Run now is refused until it finishes). */
  running: boolean
}

/** Health of one definitions file. */
export interface DefinitionsHealth {
  ok: boolean
  errors: string[]
  warnings: string[]
}

/** An agent with its live status and team ids, as the API returns it. */
export interface AgentView extends Agent {
  status: AgentStatus
  /** The agent's team (one team per agent); absent when unassigned. */
  teamId?: string
  /** The agent's role label in its team. */
  role?: string
  /** Memory and threshold settings in effect, with their sources. */
  effectiveContext: EffectiveContext
  /** Why memory or a context threshold needs the operator; never changes `status`. */
  attentionReason?: string
  /** A checkpoint request is open for this agent. */
  checkpointPending?: boolean
  /** Unread messages in the agent's inbox. */
  unread: number
  /** What the agent's CLI last reported through its status line, while it has a session. */
  live: LiveStatus | null
  /** What the agent is doing; online agents only, once the reconciler has read its pane. */
  activity?: AgentActivity
}

/**
 * POST /api/status body: what an agent's CLI shows in its status line, sent by
 * bin/spinflip-statusline.mjs with the session's own token. Every field is optional.
 */
export interface StatusReport {
  /** Model display name as the CLI shows it (may differ from the configured alias). */
  model?: string
  /** Context window used, 0-100. */
  contextPct?: number
  /** Context window size in tokens. */
  contextSize?: number
  /** Tokens in the context now. */
  usedTokens?: number
  /** Session cost so far, in USD (Claude and Codex report it). */
  costUsd?: number
}

export interface LiveStatus extends StatusReport {
  /** When the CLI last reported (ISO-8601). */
  updatedAt: string
}

/** POST /api/status reply, for the footer line. */
export interface StatusReply {
  unread: number
  /** The agent's team name; absent when unassigned. */
  team?: string
  /** The agent's role label in its team. */
  role?: string
}

/** GET /api/teams/:id */
export interface TeamView extends Team {
  members: AgentView[]
  unknownMemberIds: string[]
}

/** GET /api/whoami */
export interface WhoAmI {
  kind: 'operator' | 'agent'
  /** `human` for the operator, otherwise the agent's name. */
  name: string
  /** An agent's team (one team per agent); absent when unassigned or for the operator. */
  team?: string
  /** An agent's role label in its team. */
  role?: string
  /** The operator only: every team. */
  teams?: string[]
}

/** GET /api/browse: subdirectories of a directory under the user's home. */
export interface BrowseResponse {
  path: string
  homeDir: string
  /** null at the home directory: browsing never goes above it. */
  parent: string | null
  entries: Array<{ name: string; path: string }>
  shortcuts: Array<{ name: string; path: string; icon: string }>
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export type MessagePriority = 'low' | 'normal' | 'high' | 'urgent'

/** A message as listed: everything except the body. */
export interface MessageSummary {
  id: string
  from: string
  to: string
  viaTeam: string | null
  broadcastId: string | null
  subject: string
  priority: MessagePriority
  inReplyTo: string | null
  createdAt: string
  readAt: string | null
}

export interface Message extends MessageSummary {
  body: string
}

/** POST /api/messages. There is deliberately no `from`: the server sets it. */
export interface SendMessageInput {
  to: string
  subject: string
  body: string
  priority?: MessagePriority
  inReplyTo?: string
}

export interface SendMessageResult {
  ids: string[]
  broadcastId?: string
}

export interface MessagePage {
  items: MessageSummary[]
  nextCursor: string | null
}
