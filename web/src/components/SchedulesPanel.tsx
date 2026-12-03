import { useState } from 'react'
import { CalendarClock, ChevronDown, ChevronRight, Loader2, Pencil, Play, Plus } from 'lucide-react'
import type { AgentView, ScheduledTaskView, ScheduleRun, ScheduleRunOutcome } from '@shared/types'
import { apiPatch, apiPost, errorMessage } from '@web/api'
import { usePoll } from '@web/hooks/usePoll'
import { usePagedList } from '@web/hooks/usePagedList'
import { useToast } from '@web/contexts/ToastContext'
import { secondaryButton } from './Modal'
import EmptyState from './EmptyState'
import ScheduleFormDialog, { browserTimeZone, DAY_LABELS } from './ScheduleFormDialog'

const OUTCOME_STYLE: Record<ScheduleRunOutcome, string> = {
  pending: 'bg-blue-900/60 text-blue-300 border-blue-700',
  delivered: 'bg-emerald-900/60 text-emerald-300 border-emerald-700',
  skipped: 'bg-amber-900/60 text-amber-300 border-amber-700',
  missed: 'bg-gray-800 text-gray-400 border-gray-600',
  failed: 'bg-red-900/60 text-red-300 border-red-700',
}
const TRIGGER_LABEL = { schedule: 'scheduled', 'catch-up': 'catch-up', manual: 'Run now' } as const

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

export function daysText(t: Pick<ScheduledTaskView, 'days'>): string {
  return t.days.length === 7 ? 'Every day' : t.days.map((d) => DAY_LABELS[d]).join(', ')
}

function Outcome({ outcome }: { outcome: ScheduleRunOutcome }) {
  return <span className={`px-1.5 rounded-sm border text-[11px] leading-4 ${OUTCOME_STYLE[outcome]}`}>{outcome}</span>
}

function History({ task }: { task: ScheduledTaskView }) {
  const list = usePagedList<ScheduleRun>(`/api/schedules/${task.id}/runs?limit=20`)
  return (
    <div className="mt-2 border-t border-gray-700 pt-2" data-testid="schedule-history">
      {list.loaded && list.items.length === 0 && <p className="text-xs text-gray-500">No runs yet.</p>}
      <ul className="space-y-1.5">
        {list.items.map((r) => (
          <li key={r.id} className="text-xs" data-run={r.outcome}>
            <div className="flex items-center gap-2">
              <span className="text-gray-400 whitespace-nowrap">{when(r.dueAt)}</span>
              <Outcome outcome={r.outcome} />
              <span className="text-gray-500">{TRIGGER_LABEL[r.trigger]}</span>
            </div>
            {r.reason && <p className="text-gray-400 ml-1 mt-0.5 break-words">{r.reason}</p>}
          </li>
        ))}
      </ul>
      {list.hasOlder && (
        <button type="button" className={`${secondaryButton} mt-2`} onClick={() => void list.loadOlder()} disabled={list.loading}>
          {list.loading && <Loader2 className="w-4 h-4 animate-spin" />} Load older
        </button>
      )}
    </div>
  )
}

/** Active / Disabled switch, labelled with the state it's in. */
function ActiveSwitch({ task, disabled, onChange }: { task: ScheduledTaskView; disabled: boolean; onChange: (on: boolean) => void }) {
  const on = task.enabled
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={`${task.name}: ${on ? 'Active' : 'Disabled'}`}
      disabled={disabled}
      onClick={() => onChange(!on)}
      data-testid="schedule-enabled"
      className="inline-flex items-center gap-1.5 text-xs disabled:opacity-40"
    >
      <span className={`relative inline-block w-7 h-4 rounded-full transition-colors ${on ? 'bg-emerald-600' : 'bg-gray-600'}`}>
        <span className={`absolute top-0.5 w-3 h-3 rounded-full bg-white transition-all ${on ? 'left-3.5' : 'left-0.5'}`} />
      </span>
      <span className={on ? 'text-emerald-400' : 'text-gray-400'}>{on ? 'Active' : 'Disabled'}</span>
    </button>
  )
}

function Row({ task, disabled, onEdit, refresh }: { task: ScheduledTaskView; disabled: boolean; onEdit: () => void; refresh: () => Promise<void> }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const { addToast } = useToast()
  const zone = task.timeZone !== browserTimeZone() ? ` (${task.timeZone})` : ''
  const act = async (fn: () => Promise<unknown>, failure: string) => {
    setBusy(true)
    try {
      await fn()
    } catch (err) {
      addToast({ type: 'error', title: failure, message: errorMessage(err) })
    } finally {
      setBusy(false)
      await refresh()
    }
  }
  const Chevron = open ? ChevronDown : ChevronRight
  return (
    <li className="rounded-lg border border-gray-700 bg-gray-800/70 p-2.5" data-schedule-row={task.name}>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="font-medium truncate" title={task.name}>
            {task.name}
          </div>
          <div className="text-xs text-gray-400" data-testid="schedule-when">
            {task.agentName ?? 'unknown agent'} · {daysText(task)} at {task.time}
            {zone}
          </div>
        </div>
        <ActiveSwitch
          task={task}
          disabled={disabled || busy}
          onChange={(on) => void act(() => apiPatch(`/api/schedules/${task.id}`, { enabled: on }), `Could not update ${task.name}`)}
        />
      </div>
      <div className="mt-1.5 space-y-0.5 text-xs">
        <div className="text-gray-400" data-testid="schedule-next">
          Next: <span className="text-gray-200">{task.nextRunAt ? when(task.nextRunAt) : '—'}</span>
        </div>
        <div className="text-gray-400 flex items-center gap-1.5 flex-wrap" data-testid="schedule-last">
          Last:
          {task.running ? (
            <span className="inline-flex items-center gap-1 text-blue-300">
              <Loader2 className="w-3 h-3 animate-spin" /> running
            </span>
          ) : task.lastRun ? (
            <>
              <Outcome outcome={task.lastRun.outcome} />
              <span>{when(task.lastRun.dueAt)}</span>
            </>
          ) : (
            <span>never</span>
          )}
        </div>
        {!task.running && task.lastRun?.reason && <p className="text-gray-500 break-words">{task.lastRun.reason}</p>}
      </div>
      <div className="mt-2 flex items-center gap-1.5">
        <button
          type="button"
          className="inline-flex items-center gap-1 px-2 py-1 rounded-sm text-xs bg-gray-700 hover:bg-gray-600 disabled:opacity-40"
          disabled={disabled || busy || task.running}
          onClick={() => void act(() => apiPost(`/api/schedules/${task.id}/run`), `Could not run ${task.name}`)}
        >
          <Play className="w-3 h-3" /> Run now
        </button>
        <button
          type="button"
          className="inline-flex items-center gap-1 px-2 py-1 rounded-sm text-xs bg-gray-700 hover:bg-gray-600 disabled:opacity-40"
          disabled={disabled}
          onClick={onEdit}
        >
          <Pencil className="w-3 h-3" /> Edit
        </button>
        <button
          type="button"
          className="ml-auto inline-flex items-center gap-0.5 text-xs text-gray-400 hover:text-gray-200"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          <Chevron className="w-3.5 h-3.5" /> History
        </button>
      </div>
      {open && <History task={task} />}
    </li>
  )
}

/** The Schedules tab of the right drawer. */
export default function SchedulesPanel({ agents, disabled }: { agents: AgentView[]; disabled: boolean }) {
  const poll = usePoll<{ schedules: ScheduledTaskView[] }>('/api/schedules')
  const [dialog, setDialog] = useState<{ task?: ScheduledTaskView } | null>(null)
  const tasks = poll.data?.schedules ?? []
  return (
    <div className="flex-1 min-h-0 flex flex-col" data-testid="schedules-panel">
      <div className="flex items-center justify-between px-3 py-2 border-b border-gray-700">
        <span className="text-xs text-gray-500">
          {tasks.length} scheduled task{tasks.length === 1 ? '' : 's'}
        </span>
        <button
          type="button"
          className="inline-flex items-center gap-1 px-2 py-1 rounded-sm text-xs bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-40"
          onClick={() => setDialog({})}
          disabled={disabled || agents.length === 0}
          title={agents.length === 0 ? 'Create an agent first' : undefined}
          data-testid="new-schedule"
        >
          <Plus className="w-3.5 h-3.5" /> New task
        </button>
      </div>
      {poll.data && tasks.length === 0 ? (
        <EmptyState Icon={CalendarClock} title="No schedules yet." testId="schedules-empty">
          Use New task to run a prompt on an agent every day or on chosen weekdays.
        </EmptyState>
      ) : (
        <ul className="flex-1 min-h-0 overflow-y-auto custom-scrollbar p-2 space-y-2">
          {tasks.map((t) => (
            <Row key={t.id} task={t} disabled={disabled} onEdit={() => setDialog({ task: t })} refresh={poll.refresh} />
          ))}
        </ul>
      )}
      {dialog && (
        <ScheduleFormDialog
          task={dialog.task}
          agents={agents}
          disabled={disabled}
          onClose={() => setDialog(null)}
          onSaved={() => {
            setDialog(null)
            void poll.refresh()
          }}
        />
      )}
    </div>
  )
}
