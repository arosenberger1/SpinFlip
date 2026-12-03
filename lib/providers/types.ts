import type { Agent, ProviderId } from '@shared/types'
import type { ProgramKind } from '@lib/tmux-submit'

export interface ExitStep {
  text?: string
  key?: string
  waitMs?: number
}

/** Everything SpinFlip needs to know to run one agent CLI. */
export interface ProviderAdapter {
  id: ProviderId
  /** The executable, looked up on PATH by the shell at wake. */
  binary: string
  /** argv for launching `agent`: [binary, ...args]. Quoted with shellQuote at wake. */
  buildCommand(agent: Agent): string[]
  /**
   * Optional setup run at wake just before buildCommand (e.g. Cursor writes the
   * agent's own config folder). A failure is logged and the launch goes ahead.
   */
  prepareLaunch?(agent: Agent): void
  /** Composer and running-turn signals for lib/tmux-submit.ts. */
  programKind: ProgramKind
  /** How long wake waits for the composer to accept input. */
  readyTimeoutMs: number
  /** Graceful-exit steps, sent in order at hibernate. */
  exitSequence: ExitStep[]
  /** Allowed values for agent.permissionMode (empty: the field isn't supported). */
  permissionModes: string[]
  /** A pane matching any of these has an open permission, question or trust prompt. */
  blockingPromptPatterns: RegExp[]
  /**
   * The CLI's own compaction command, typed when a context threshold compacts.
   * Unset: the provider can't compact, so a compact threshold is
   * inactive for it.
   */
  compactCommand?: string
}
