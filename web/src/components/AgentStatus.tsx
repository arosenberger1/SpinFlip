import { AlertTriangle, CheckCircle2, Hand, Loader2, Moon, Unlink, XCircle, type LucideIcon } from 'lucide-react'
import type { AgentView } from '@shared/types'
import { STATUS_LABEL, STATUS_STYLE } from '@web/lib/agent-ui'

/** The status pill: a coloured dot and the status, the dot pulsing while the agent wakes. */
export function StatusPill({ status }: { status: AgentView['status'] }) {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 text-[11px] font-medium leading-[18px] ${STATUS_STYLE[status]}`}
      data-testid="status"
      data-status={status}
    >
      <span className={`h-1.5 w-1.5 rounded-full bg-current ${status === 'waking' ? 'motion-safe:animate-pulse' : ''}`} aria-hidden />
      {STATUS_LABEL[status]}
    </span>
  )
}

/** Eight dots in a ring, stepping round: the "Working" spinner. */
function DotsSpinner({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={`${className} motion-safe:animate-[spin_1s_steps(8)_infinite]`} aria-hidden>
      {Array.from({ length: 8 }, (_, i) => {
        const a = (i * Math.PI) / 4
        return <circle key={i} cx={12 + 9 * Math.sin(a)} cy={12 - 9 * Math.cos(a)} r={2} fill="currentColor" opacity={0.25 + (0.75 * i) / 7} />
      })}
    </svg>
  )
}

type Indicator = { key: string; label: string; color: string; Icon?: LucideIcon; motion?: string; title: string }

/** What the activity indicator shows for an agent; null for an online agent whose pane hasn't been read yet. */
export function indicatorFor(agent: Pick<AgentView, 'status' | 'activity'>): Indicator | null {
  switch (agent.status) {
    case 'online':
      if (agent.activity === 'working') return { key: 'working', label: 'Working', color: 'text-blue-400', title: 'A turn is running' }
      if (agent.activity === 'waiting')
        return {
          key: 'waiting',
          label: 'Needs input',
          color: 'text-amber-400',
          Icon: Hand,
          motion: 'motion-safe:animate-pulse',
          title: 'A permission or question prompt is open in its terminal',
        }
      if (agent.activity === 'ready') return { key: 'ready', label: 'Ready', color: 'text-emerald-400', Icon: CheckCircle2, title: 'Idle at its prompt' }
      return null
    case 'waking':
      return { key: 'starting', label: 'Starting', color: 'text-blue-400', Icon: Loader2, motion: 'motion-safe:animate-spin', title: 'Starting its CLI' }
    case 'hibernated':
      return { key: 'asleep', label: 'Asleep', color: 'text-gray-400', Icon: Moon, title: 'No session' }
    case 'needs-attention':
      return {
        key: 'check',
        label: 'Check terminal',
        color: 'text-amber-400',
        Icon: AlertTriangle,
        title: 'Its CLI never became ready, or its start prompt was not confirmed as sent',
      }
    case 'exited':
      return { key: 'exited', label: 'CLI exited', color: 'text-red-400', Icon: XCircle, title: 'The CLI exited; its shell is still there' }
    case 'orphaned':
      return { key: 'orphaned', label: 'Restart needed', color: 'text-red-400', Icon: Unlink, title: 'Its session outlived a server restart and has no token' }
  }
}

/** The activity indicator at the bottom right of a card: an icon and a word. */
export function ActivityIndicator({ agent }: { agent: Pick<AgentView, 'status' | 'activity'> }) {
  const ind = indicatorFor(agent)
  if (!ind) return null
  const { Icon } = ind
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 text-xs font-medium ${ind.color}`}
      title={ind.title}
      data-testid="activity"
      data-activity={ind.key}
    >
      {Icon ? <Icon className={`h-4 w-4 ${ind.motion ?? ''}`} aria-hidden /> : <DotsSpinner className="h-4 w-4" />}
      <span className="text-gray-200">{ind.label}</span>
    </span>
  )
}
