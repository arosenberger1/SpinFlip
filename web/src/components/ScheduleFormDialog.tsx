import { useMemo, useState } from 'react'
import { FolderOpen, Trash2 } from 'lucide-react'
import type { AgentView, ScheduledTaskView, Weekday } from '@shared/types'
import { WEEKDAYS } from '@shared/constants'
import { apiDelete, apiPatch, apiPost, errorMessage } from '@web/api'
import Modal, { dangerButton, inputClass, labelClass, primaryButton, secondaryButton } from './Modal'
import DirectoryPicker from './DirectoryPicker'

interface Props {
  /** The task to edit, or undefined to create one. */
  task?: ScheduledTaskView
  agents: AgentView[]
  disabled: boolean
  onClose: () => void
  onSaved: () => void
}

export const DAY_LABELS: Record<Weekday, string> = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' }
const WORKDAYS: Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri']

export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

function timeZones(current: string): string[] {
  let zones: string[] = []
  try {
    zones = Intl.supportedValuesOf('timeZone')
  } catch {
    // Older browsers: just the current and browser zones.
  }
  return [...new Set([current, browserTimeZone(), 'UTC', ...zones])].sort()
}

/** Create, edit or delete a scheduled task. */
export default function ScheduleFormDialog({ task, agents, disabled, onClose, onSaved }: Props) {
  const [name, setName] = useState(task?.name ?? '')
  const [agentId, setAgentId] = useState(task?.agentId ?? agents[0]?.id ?? '')
  const [repeat, setRepeat] = useState<'daily' | 'weekly'>(task && task.days.length < 7 ? 'weekly' : 'daily')
  const [days, setDays] = useState<Weekday[]>(task && task.days.length < 7 ? task.days : WORKDAYS)
  const [time, setTime] = useState(task?.time ?? '09:00')
  const [timeZone, setTimeZone] = useState(task?.timeZone ?? browserTimeZone())
  const [prompt, setPrompt] = useState(task?.prompt ?? '')
  const [workingDirectory, setWorkingDirectory] = useState(task?.workingDirectory ?? '')
  const [browsing, setBrowsing] = useState(false)
  const [enabled, setEnabled] = useState(task?.enabled ?? true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const zones = useMemo(() => timeZones(timeZone), [timeZone])

  const chosenDays: Weekday[] = repeat === 'daily' ? [...WEEKDAYS] : WEEKDAYS.filter((d) => days.includes(d))
  const toggleDay = (d: Weekday) => setDays((cur) => (cur.includes(d) ? cur.filter((x) => x !== d) : [...cur, d]))

  async function save() {
    setBusy(true)
    setError('')
    const body = { name, agentId, time, days: chosenDays, timeZone, prompt, enabled }
    try {
      if (task) await apiPatch(`/api/schedules/${task.id}`, { ...body, workingDirectory: workingDirectory || null })
      else await apiPost('/api/schedules', { ...body, ...(workingDirectory ? { workingDirectory } : {}) })
      onSaved()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function remove() {
    if (!task) return
    setBusy(true)
    try {
      await apiDelete(`/api/schedules/${task.id}`)
      onSaved()
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  const dayButton = (on: boolean) =>
    `px-2.5 py-1 rounded-sm text-xs font-medium border ${on ? 'bg-blue-600 border-blue-600 text-white' : 'border-gray-600 text-gray-300 hover:bg-gray-700'}`
  const canSave = !!name.trim() && !!agentId && !!time && !!prompt.trim() && chosenDays.length > 0
  return (
    <Modal title={task ? `Edit ${task.name}` : 'New scheduled task'} onClose={onClose} wide>
      <form
        className="space-y-4"
        data-testid="schedule-form"
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className={labelClass} htmlFor="schedule-name">
              Name
            </label>
            <input
              id="schedule-name"
              className={inputClass}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. nightly report"
              maxLength={64}
              required
            />
          </div>
          <div>
            <label className={labelClass} htmlFor="schedule-agent">
              Agent
            </label>
            <select id="schedule-agent" className={inputClass} value={agentId} onChange={(e) => setAgentId(e.target.value)} required>
              {!agentId && <option value="">Choose…</option>}
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label ? `${a.label} (${a.name})` : a.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div>
          <span className={labelClass}>Repeat</span>
          <div className="flex flex-wrap items-center gap-3">
            <div className="inline-flex rounded-md border border-gray-600 overflow-hidden" role="radiogroup" aria-label="Repeat">
              {(['daily', 'weekly'] as const).map((r) => (
                <button
                  key={r}
                  type="button"
                  role="radio"
                  aria-checked={repeat === r}
                  data-repeat={r}
                  onClick={() => setRepeat(r)}
                  className={`px-3 py-1 text-sm ${repeat === r ? 'bg-blue-600 text-white' : 'text-gray-300 hover:bg-gray-700'}`}
                >
                  {r === 'daily' ? 'Daily' : 'Weekly'}
                </button>
              ))}
            </div>
            {repeat === 'weekly' && (
              <div className="flex gap-1" role="group" aria-label="Days">
                {WEEKDAYS.map((d) => (
                  <button
                    key={d}
                    type="button"
                    aria-pressed={days.includes(d)}
                    data-day={d}
                    className={dayButton(days.includes(d))}
                    onClick={() => toggleDay(d)}
                  >
                    {DAY_LABELS[d]}
                  </button>
                ))}
              </div>
            )}
          </div>
          {repeat === 'weekly' && chosenDays.length === 0 && <p className="mt-1 text-xs text-amber-400">Pick at least one day.</p>}
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className={labelClass} htmlFor="schedule-time">
              Time
            </label>
            <input id="schedule-time" type="time" className={inputClass} value={time} onChange={(e) => setTime(e.target.value)} required />
          </div>
          <div>
            <label className={labelClass} htmlFor="schedule-zone">
              Time zone
            </label>
            <select id="schedule-zone" className={inputClass} value={timeZone} onChange={(e) => setTimeZone(e.target.value)}>
              {zones.map((z) => (
                <option key={z} value={z}>
                  {z}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div>
          <label className={labelClass} htmlFor="schedule-prompt">
            Task prompt
          </label>
          <textarea
            id="schedule-prompt"
            rows={5}
            className={`${inputClass} font-mono`}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="What the agent should do"
            required
          />
          <p className="mt-1 text-xs text-gray-500">
            Typed into the agent at the scheduled time. If the agent is hibernated it's woken, and this replaces its start prompt. Variables:{' '}
            <code>{'${agentName}'}</code>, <code>{'${workingDirectory}'}</code>, <code>{'${teams}'}</code>.
          </p>
        </div>

        <div>
          <label className={labelClass} htmlFor="schedule-dir">
            Working directory (optional)
          </label>
          <div className="flex gap-2">
            <input
              id="schedule-dir"
              className={`${inputClass} font-mono`}
              value={workingDirectory}
              onChange={(e) => setWorkingDirectory(e.target.value)}
              placeholder="the agent's own directory"
            />
            <button type="button" className={secondaryButton} onClick={() => setBrowsing((b) => !b)}>
              <FolderOpen className="w-4 h-4" /> {browsing ? 'Hide' : 'Browse'}
            </button>
          </div>
          {browsing && (
            <div className="mt-2 h-56 rounded-sm border border-gray-700 overflow-hidden">
              <DirectoryPicker value={workingDirectory} onChange={setWorkingDirectory} />
            </div>
          )}
          <p className="mt-1 text-xs text-gray-500">Used only when the task wakes or restarts the agent.</p>
        </div>

        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} data-testid="schedule-form-active" /> Active
        </label>

        {error && (
          <p className="text-sm text-red-400" role="alert">
            {error}
          </p>
        )}
        <div className="flex items-center justify-between pt-2">
          <div>
            {task &&
              (confirmDelete ? (
                <span className="flex items-center gap-2 text-sm">
                  Delete {task.name}? Its run history is kept.
                  <button type="button" className={dangerButton} disabled={busy || disabled} onClick={() => void remove()}>
                    Delete task
                  </button>
                  <button type="button" className={secondaryButton} onClick={() => setConfirmDelete(false)}>
                    Cancel
                  </button>
                </span>
              ) : (
                <button type="button" className={secondaryButton} disabled={disabled} onClick={() => setConfirmDelete(true)}>
                  <Trash2 className="w-4 h-4" /> Delete
                </button>
              ))}
          </div>
          <div className="flex gap-2">
            <button type="button" className={secondaryButton} onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className={primaryButton} disabled={busy || disabled || !canSave}>
              {task ? 'Save' : 'Create task'}
            </button>
          </div>
        </div>
      </form>
    </Modal>
  )
}
