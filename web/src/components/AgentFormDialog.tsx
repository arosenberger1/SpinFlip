import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import { ArrowLeft, ArrowRight, Check, FolderOpen, Info, Layers, Trash2, Users, X } from 'lucide-react'
import type { AgentView, ProviderId, ScheduledTaskView, TeamView } from '@shared/types'
import { DEFAULT_START_PROMPT, MAX_TEAM_SIZE } from '@shared/constants'
import { RESERVED_AGENT_NAMES, isValidAgentName } from '@shared/names'
import { ApiError, apiDelete, apiGet, apiPatch, apiPost, apiPutRaw, errorMessage } from '@web/api'
import { useToast } from '@web/contexts/ToastContext'
import { dangerButton, inputClass, labelClass, primaryButton, secondaryButton } from './Modal'
import AvatarUpload from './AvatarUpload'
import { ContextOverrideFields, EffectiveContextSummary, type ContextOverrides } from './ContextFields'
import DirectoryPicker from './DirectoryPicker'

interface ProviderInfo {
  id: ProviderId
  permissionModes: string[]
  /** Has a compact command. */
  canCompact: boolean
}

interface Props {
  /** The agent to edit, or undefined to create one. */
  agent?: AgentView
  /** When creating: the team selected in the sidebar, offered as the new agent's team. */
  team?: TeamView | null
  /** Every team, for the Team choice. */
  teams: TeamView[]
  /** Every agent, to refuse a name that's taken before asking the server. */
  agents: AgentView[]
  disabled: boolean
  onClose: () => void
  onSaved: () => void
}

const STEPS = ['Identity & Configuration', 'Working Directory', 'Prompt, Context & Memory'] as const

/** The step that holds a field the server refused, so its error is next to it. */
const FIELD_STEP: Record<string, number> = {
  name: 0,
  label: 0,
  provider: 0,
  model: 0,
  permissionMode: 0,
  cliArgs: 0,
  workingDirectory: 1,
}

type Errors = Partial<Record<'name' | 'provider' | 'workingDirectory', string>>

/**
 * Create, edit or delete an agent in three steps: identity and
 * configuration with its team, the working directory, then the start
 * prompt with memory and the context threshold. Creating moves through the
 * steps with Next, which checks each one; editing opens any step and saves from
 * any step.
 */
export default function AgentFormDialog({ agent, team, teams, agents, disabled, onClose, onSaved }: Props) {
  const editing = !!agent
  const { addToast } = useToast()
  const [step, setStep] = useState(0)
  /** Create: the furthest step reached, so a finished step can be reopened. */
  const [reached, setReached] = useState(0)
  /** Steps whose errors are shown (after Next or Save was pressed on them). */
  const [checked, setChecked] = useState<Set<number>>(new Set())
  const [providers, setProviders] = useState<ProviderInfo[]>([])
  const [name, setName] = useState(agent?.name ?? '')
  const [label, setLabel] = useState(agent?.label ?? '')
  const [provider, setProvider] = useState<ProviderId | ''>(agent?.provider ?? '')
  const [model, setModel] = useState(agent?.model ?? '')
  const [permissionMode, setPermissionMode] = useState(agent?.permissionMode ?? '')
  const [cliArgs, setCliArgs] = useState(agent?.cliArgs ?? '')
  const [workingDirectory, setWorkingDirectory] = useState(agent?.workingDirectory ?? '')
  const [browsing, setBrowsing] = useState(!agent)
  // New agents start with the default prompt; existing ones keep theirs.
  const [startPrompt, setStartPrompt] = useState(agent ? (agent.startPrompt ?? '') : DEFAULT_START_PROMPT)
  const [avatar, setAvatar] = useState<Blob | null | undefined>(undefined)
  // The agent's own memory and threshold settings; null uses the global one.
  const [context, setContext] = useState<ContextOverrides>({ memory: agent?.memory ?? null, contextThreshold: agent?.contextThreshold ?? null })
  // One team per agent.
  const [teamId, setTeamId] = useState(agent ? (agent.teamId ?? '') : (team?.id ?? ''))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  // How many scheduled tasks and checkpoints a delete would take with it.
  const [taskCount, setTaskCount] = useState<number | null>(null)
  const [checkpointCount, setCheckpointCount] = useState<number | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  useEffect(() => {
    if (!confirmDelete || !agent) return
    apiGet<{ schedules: ScheduledTaskView[] }>('/api/schedules')
      .then((r) => setTaskCount(r.schedules.filter((s) => s.agentId === agent.id).length))
      .catch(() => setTaskCount(null))
    apiGet<{ checkpoints: unknown[] }>(`/api/agents/${agent.id}/checkpoints`)
      .then((r) => setCheckpointCount(r.checkpoints.length))
      .catch(() => setCheckpointCount(null))
  }, [confirmDelete, agent])
  const goesToo = [
    taskCount ? `${taskCount} scheduled task${taskCount === 1 ? '' : 's'}` : '',
    checkpointCount ? `${checkpointCount} checkpoint${checkpointCount === 1 ? '' : 's'}` : '',
  ].filter(Boolean)

  useEffect(() => {
    apiGet<{ providers: ProviderInfo[] }>('/api/providers')
      .then((r) => {
        setProviders(r.providers)
        if (!agent && r.providers.length) setProvider((p) => p || r.providers[0].id)
      })
      .catch((err) => setError(errorMessage(err)))
  }, [agent])

  const modes = useMemo(() => providers.find((p) => p.id === provider)?.permissionModes ?? [], [providers, provider])
  useEffect(() => {
    if (permissionMode && providers.length && !modes.includes(permissionMode)) setPermissionMode('')
  }, [provider, providers, modes, permissionMode])

  function errorsOf(i: number): Errors {
    const e: Errors = {}
    if (i === 0) {
      if (!name) e.name = 'Enter a name.'
      else if (RESERVED_AGENT_NAMES.has(name)) e.name = `"${name}" is reserved; choose another name.`
      else if (!isValidAgentName(name)) e.name = 'Use 1–32 lowercase letters, digits and hyphens, starting with a letter or digit.'
      else if (agents.some((a) => a.name === name && a.id !== agent?.id)) e.name = `An agent named ${name} already exists.`
      if (!provider) e.provider = 'Choose a provider.'
    }
    if (i === 1) {
      if (!workingDirectory.trim()) e.workingDirectory = 'Choose a working directory.'
      else if (!workingDirectory.startsWith('/')) e.workingDirectory = 'Use an absolute path, starting with /.'
    }
    return e
  }
  const valid = (i: number) => Object.keys(errorsOf(i)).length === 0
  const shown: Errors = checked.has(step) ? errorsOf(step) : {}
  const check = (i: number) => setChecked((c) => new Set(c).add(i))

  /** Create: a step can be opened once reached, if every step before it is valid. Edit: any step. */
  const canOpen = (i: number) => editing || i <= step || (i <= reached && [...Array(i).keys()].every(valid))
  function open(i: number) {
    if (!canOpen(i)) return
    setError('')
    setStep(i)
  }
  function next() {
    check(step)
    if (!valid(step)) return
    setError('')
    setStep(step + 1)
    setReached((r) => Math.max(r, step + 1))
  }

  /** Put the agent in the chosen team, or take it out. */
  async function saveTeam(id: string) {
    const from = agent?.teamId ?? ''
    if (teamId === from) return
    if (teamId) {
      // Read the team now, so a member added since the dialog opened isn't dropped.
      const t = await apiGet<TeamView>(`/api/teams/${teamId}`)
      await apiPatch(`/api/teams/${teamId}`, {
        agentIds: t.agentIds.includes(id) ? t.agentIds : [...t.agentIds, id],
        ...(from && from !== teamId ? { move: true } : {}),
      })
    } else if (from) {
      await apiDelete(`/api/teams/${from}/members/${id}`)
    }
  }

  async function save() {
    // Every step is checked; the first one with a problem opens.
    const bad = [0, 1, 2].find((i) => !valid(i))
    if (bad !== undefined) {
      check(bad)
      setStep(bad)
      return
    }
    setBusy(true)
    setError('')
    let saved: AgentView
    try {
      saved = !agent
        ? await apiPost<AgentView>('/api/agents', {
            name,
            label: label || undefined,
            provider,
            model: model || undefined,
            permissionMode: permissionMode || undefined,
            cliArgs: cliArgs || undefined,
            workingDirectory,
            startPrompt: startPrompt || undefined,
            ...(context.memory !== null ? { memory: context.memory } : {}),
            ...(context.contextThreshold ? { contextThreshold: context.contextThreshold } : {}),
          })
        : await apiPatch<AgentView>(`/api/agents/${agent.id}`, {
            ...(name !== agent.name ? { name } : {}),
            label: label || null,
            provider,
            model: model || null,
            permissionMode: permissionMode || null,
            cliArgs: cliArgs || null,
            workingDirectory,
            startPrompt: startPrompt || null,
            memory: context.memory,
            contextThreshold: context.contextThreshold,
          })
    } catch (err) {
      setError(errorMessage(err))
      const at = err instanceof ApiError && err.field ? FIELD_STEP[err.field] : undefined
      if (at !== undefined) setStep(at)
      setBusy(false)
      return
    }
    // The agent is saved; a team or avatar failure is reported without losing it.
    const missed: string[] = []
    try {
      await saveTeam(saved.id)
    } catch (err) {
      const t = teams.find((x) => x.id === teamId)
      missed.push(`${t ? `Team ${t.name}` : 'The team change'} was not saved: ${errorMessage(err)}`)
    }
    try {
      if (avatar) await apiPutRaw(`/api/agents/${saved.id}/avatar`, avatar, 'image/png')
      else if (avatar === null && agent?.avatarFile) await apiDelete(`/api/agents/${saved.id}/avatar`)
    } catch (err) {
      missed.push(`The image was not saved: ${errorMessage(err)}`)
    }
    if (missed.length && agent) {
      setError(`Saved ${saved.name}, but: ${missed.join(' ')}`)
      setBusy(false)
      return
    }
    if (missed.length) addToast({ type: 'error', title: `Created ${saved.name}, with problems`, message: missed.join(' ') })
    onSaved()
  }

  async function remove() {
    if (!agent) return
    setBusy(true)
    try {
      await apiDelete(`/api/agents/${agent.id}`)
      onSaved()
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault()
    if (busy || disabled) return
    // Enter in a field moves on while creating; the last step (or any step when editing) saves.
    if (!editing && step < STEPS.length - 1) next()
    else void save()
  }

  const title = agent ? `Edit ${agent.name}` : 'New Agent'
  const avatarUrl = agent?.avatarFile ? `/api/agents/${agent.id}/avatar?v=${encodeURIComponent(agent.updatedAt)}` : undefined
  const currentTeam = agent?.teamId ? teams.find((t) => t.id === agent.teamId) : undefined
  const teamNote = !agent
    ? ''
    : teamId && agent.teamId && teamId !== agent.teamId
      ? `Saving moves ${agent.name} out of ${currentTeam?.name ?? 'its team'}.${currentTeam?.leadAgentId === agent.id ? ` It leads ${currentTeam.name}, which will have no lead.` : ''}`
      : !teamId && agent.teamId
        ? `Saving takes ${agent.name} out of ${currentTeam?.name ?? 'its team'}.${currentTeam?.leadAgentId === agent.id ? ` It leads ${currentTeam?.name}, which will have no lead.` : ''}`
        : ''

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid="agent-dialog"
    >
      <form className="w-[1000px] max-w-full max-h-[92vh] flex flex-col rounded-xl border border-gray-700 bg-gray-800 shadow-2xl" onSubmit={submit} noValidate>
        <header className="flex items-start gap-4 px-6 pt-5 pb-4 border-b border-gray-700">
          <div className="shrink-0 w-12 h-12 rounded-lg border border-blue-500/30 bg-blue-500/15 flex items-center justify-center text-blue-400" aria-hidden>
            <Layers className="w-6 h-6" />
          </div>
          <div className="flex-1 min-w-0">
            <h2 className="text-xl font-semibold text-gray-100">{title}</h2>
            <p className="text-sm text-gray-400 truncate">
              {agent ? `Change ${agent.name}'s identity, working directory and start prompt.` : 'Create and configure a new agent for SpinFlip.'}
            </p>
          </div>
          <button type="button" onClick={onClose} className="p-1 text-gray-400 hover:text-gray-100" aria-label="Close">
            <X className="w-5 h-5" />
          </button>
        </header>

        <nav className="px-6 pt-4" aria-label="Steps">
          <ol className="flex items-center gap-3 pb-3 border-b border-gray-700">
            {STEPS.map((s, i) => {
              // Create: a step is done once left forward and still valid. Edit: no step is "done".
              const done = !editing && i !== step && i < reached && valid(i)
              return (
                <li key={s} className={`flex items-center gap-3 min-w-0 ${i < STEPS.length - 1 ? 'flex-1' : ''}`}>
                  <button
                    type="button"
                    className="relative flex items-center gap-2.5 min-w-0 rounded-md disabled:cursor-not-allowed"
                    onClick={() => open(i)}
                    disabled={i !== step && !canOpen(i)}
                    aria-current={i === step ? 'step' : undefined}
                    data-step={i + 1}
                    data-state={i === step ? 'active' : done ? 'done' : 'todo'}
                  >
                    <span
                      className={`shrink-0 w-8 h-8 rounded-full flex items-center justify-center text-sm font-semibold border ${
                        i === step
                          ? 'bg-blue-600 border-blue-400 text-white ring-4 ring-blue-500/20'
                          : done
                            ? 'bg-blue-600 border-blue-500 text-white'
                            : 'border-gray-500 text-gray-300'
                      }`}
                    >
                      {done ? (
                        <>
                          <Check className="w-4 h-4" aria-hidden />
                          <span className="sr-only">done</span>
                        </>
                      ) : (
                        i + 1
                      )}
                    </span>
                    <span className={`text-sm truncate ${i === step ? 'font-semibold text-gray-100' : 'hidden md:inline text-gray-300'}`}>{s}</span>
                    {/* The progress underline, on the list's bottom border under the active step. */}
                    {i === step && <span className="absolute -left-3 -right-3 -bottom-[13px] h-0.5 rounded-full bg-blue-500" aria-hidden />}
                  </button>
                  {i < STEPS.length - 1 && <span className="flex-1 min-w-4 h-px bg-gray-600" aria-hidden />}
                </li>
              )
            })}
          </ol>
        </nav>

        <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar px-6 py-5" data-testid={`agent-step-${step + 1}`}>
          {step === 0 && (
            <Split
              about={
                <About
                  intro="Define the agent's identity and how its CLI runs."
                  points={[
                    'The name is also its tmux session and its message address: lowercase letters, digits and hyphens.',
                    'Choose the provider, and a model if not the provider’s default.',
                    'The permission mode and any extra CLI arguments apply at every wake.',
                    'Put it in a team; you can change it later.',
                  ]}
                />
              }
            >
              <AvatarUpload name={label || name} currentUrl={avatarUrl} value={avatar} onChange={setAvatar} />
              <div className="grid sm:grid-cols-2 gap-x-4 gap-y-3">
                <Field id="agent-name" label="Name" error={shown.name}>
                  <input
                    id="agent-name"
                    className={inputClass}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="e.g. backend-dev"
                    autoFocus={!editing}
                    aria-invalid={!!shown.name}
                    aria-describedby={shown.name ? 'agent-name-error' : undefined}
                  />
                </Field>
                <Field id="agent-label" label="Display label">
                  <input
                    id="agent-label"
                    className={`${inputClass} placeholder:italic`}
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                    placeholder="Optional"
                  />
                </Field>
                <Field id="agent-provider" label="Provider" error={shown.provider}>
                  <select
                    id="agent-provider"
                    className={inputClass}
                    value={provider}
                    onChange={(e) => setProvider(e.target.value as ProviderId)}
                    aria-invalid={!!shown.provider}
                  >
                    {!provider && <option value="">Choose…</option>}
                    {providers.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.id}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field id="agent-model" label="Model">
                  <input
                    id="agent-model"
                    className={`${inputClass} placeholder:italic`}
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                    placeholder="Provider default"
                  />
                </Field>
                <Field id="agent-permission" label="Permission mode">
                  <select
                    id="agent-permission"
                    className={inputClass}
                    value={permissionMode}
                    onChange={(e) => setPermissionMode(e.target.value)}
                    disabled={!modes.length}
                  >
                    <option value="">{modes.length ? 'Provider default' : 'Not supported'}</option>
                    {modes.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field id="agent-cliargs" label="Extra CLI arguments">
                  <input
                    id="agent-cliargs"
                    className={`${inputClass} font-mono placeholder:italic placeholder:font-sans`}
                    value={cliArgs}
                    onChange={(e) => setCliArgs(e.target.value)}
                    placeholder="Optional"
                  />
                </Field>
              </div>
              <section className="rounded-lg border border-gray-700 bg-gray-900/40 p-4 space-y-3" data-testid="agent-team">
                <div className="flex items-start gap-3">
                  <Users className="w-5 h-5 mt-0.5 shrink-0 text-blue-400" aria-hidden />
                  <div>
                    <h3 className="font-semibold text-gray-100">Team assignment</h3>
                    <p className="text-sm text-gray-400">Put this agent in a team. An agent is in one team at most.</p>
                  </div>
                </div>
                <div className="grid sm:grid-cols-2 gap-x-4 gap-y-3">
                  <Field id="agent-team" label="Team">
                    <select id="agent-team" className={inputClass} value={teamId} onChange={(e) => setTeamId(e.target.value)}>
                      <option value="">None</option>
                      {teams.map((t) => {
                        const full = t.agentIds.length >= MAX_TEAM_SIZE && !(agent && t.agentIds.includes(agent.id))
                        return (
                          <option key={t.id} value={t.id} disabled={full}>
                            {t.name}
                            {full ? ' (full)' : ''}
                          </option>
                        )
                      })}
                    </select>
                  </Field>
                </div>
                {teamNote && (
                  <p className="text-xs text-amber-400" data-testid="team-move-note">
                    {teamNote}
                  </p>
                )}
              </section>
            </Split>
          )}

          {step === 1 && (
            <Split
              about={
                <About
                  intro="The working directory is where the agent's CLI starts, and the folder it works in."
                  points={[
                    'Choose the project root the agent should use.',
                    'It must be an existing folder on this machine.',
                    'Type a path, or use the browser to avoid mistakes.',
                  ]}
                />
              }
            >
              <div className="flex items-start gap-3">
                <FolderOpen className="w-5 h-5 mt-0.5 shrink-0 text-blue-400" aria-hidden />
                <div>
                  <h3 className="font-semibold text-gray-100">Working directory</h3>
                  <p className="text-sm text-gray-400">Choose the folder the agent should work from.</p>
                </div>
              </div>
              <div>
                <label className="sr-only" htmlFor="agent-dir">
                  Working directory
                </label>
                <div className="flex gap-2">
                  <input
                    id="agent-dir"
                    className={`${inputClass} font-mono`}
                    value={workingDirectory}
                    onChange={(e) => setWorkingDirectory(e.target.value)}
                    placeholder="/path/to/project"
                    autoFocus={!editing}
                    aria-invalid={!!shown.workingDirectory}
                    aria-describedby={shown.workingDirectory ? 'agent-dir-error' : undefined}
                  />
                  <button type="button" className={`${secondaryButton} shrink-0`} onClick={() => setBrowsing((b) => !b)}>
                    <FolderOpen className="w-4 h-4" /> {browsing ? 'Hide' : 'Browse'}
                  </button>
                </div>
                <FieldError id="agent-dir-error" text={shown.workingDirectory} />
              </div>
              {browsing && (
                <div className="h-72 rounded-md border border-gray-700 overflow-hidden">
                  <DirectoryPicker value={workingDirectory} onChange={setWorkingDirectory} />
                </div>
              )}
            </Split>
          )}

          {step === 2 && (
            <div className="space-y-5">
              <section className="rounded-lg border border-gray-700 bg-gray-900/40 p-4 space-y-3">
                <label className="block font-semibold text-gray-100" htmlFor="agent-start">
                  Start prompt
                </label>
                <textarea
                  id="agent-start"
                  rows={8}
                  className={`${inputClass} font-mono leading-relaxed`}
                  value={startPrompt}
                  onChange={(e) => setStartPrompt(e.target.value)}
                  placeholder="Typed into the CLI after every wake"
                />
                <p className="flex items-start gap-2 rounded-md border border-gray-700 bg-gray-800 px-3 py-2 text-xs text-gray-400">
                  <Info className="w-4 h-4 shrink-0 text-blue-400" aria-hidden />
                  <span>
                    Typed into the CLI after every wake. Variables: <code>{'${agentName}'}</code>, <code>{'${teams}'}</code> and{' '}
                    <code>{'${workingDirectory}'}</code> (the agent&apos;s name, its team&apos;s name and its working directory).
                  </span>
                </p>
              </section>
              <section className="rounded-lg border border-gray-700 bg-gray-900/40 p-4 space-y-3">
                <div>
                  <h3 className="font-semibold text-gray-100">Memory & Context Policy</h3>
                  <p className="text-sm text-gray-400">
                    Whether the agent keeps checkpoints and gets its memory at wake, and what happens when its context fills up.
                  </p>
                </div>
                <ContextOverrideFields
                  value={context}
                  onChange={setContext}
                  inheritLabel="Use global"
                  idPrefix="agent"
                  canCompact={providers.find((p) => p.id === provider)?.canCompact ?? true}
                  plain
                />
                {agent && (
                  <EffectiveContextSummary
                    ctx={agent.effectiveContext}
                    reportsContext={agent.status === 'online' ? agent.live?.contextPct !== undefined : undefined}
                  />
                )}
              </section>
            </div>
          )}
        </div>

        {(error || confirmDelete) && (
          <div className="px-6 pb-3 space-y-2">
            {error && (
              <p className="text-sm text-red-400" role="alert">
                {error}
              </p>
            )}
            {agent && confirmDelete && (
              <div className="flex flex-wrap items-center gap-2 rounded-md border border-red-500/40 bg-red-500/10 p-2 text-sm">
                <span className="flex-1 min-w-0" data-testid="agent-delete-warning">
                  Delete {agent.name}? Its messages are kept
                  {goesToo.length
                    ? `; its ${goesToo.join(' and ')} ${goesToo.length > 1 || (taskCount ?? 0) + (checkpointCount ?? 0) > 1 ? 'are' : 'is'} deleted too.`
                    : '.'}
                </span>
                <button type="button" className={dangerButton} disabled={busy || disabled} onClick={() => void remove()}>
                  Delete agent
                </button>
                <button type="button" className={secondaryButton} onClick={() => setConfirmDelete(false)}>
                  Cancel
                </button>
              </div>
            )}
          </div>
        )}

        <footer className="flex items-center gap-2 px-6 py-4 border-t border-gray-700">
          <div className="flex-1 min-w-0">
            {agent
              ? !confirmDelete && (
                  <button type="button" className={secondaryButton} disabled={disabled} onClick={() => setConfirmDelete(true)}>
                    <Trash2 className="w-4 h-4" /> Delete
                  </button>
                )
              : step > 0 && (
                  <button type="button" className={secondaryButton} onClick={() => open(step - 1)} data-testid="agent-back">
                    <ArrowLeft className="w-4 h-4" /> Back
                  </button>
                )}
          </div>
          <button type="button" className={secondaryButton} onClick={onClose}>
            Cancel
          </button>
          {/* Distinct keys: Next must not turn into the submit button during its own click. */}
          {!editing && step < STEPS.length - 1 ? (
            <button key="next" type="button" className={primaryButton} onClick={next} data-testid="agent-next">
              Next <ArrowRight className="w-4 h-4" />
            </button>
          ) : (
            <button key="save" type="submit" className={primaryButton} disabled={busy || disabled} data-testid="agent-save">
              {agent ? 'Save' : 'Create Agent'}
            </button>
          )}
        </footer>
      </form>
    </div>
  )
}

/** The step's fields on the left and its "About this step" panel on the right (stacked when narrow). */
function Split({ children, about }: { children: ReactNode; about: ReactNode }) {
  return (
    <div className="grid gap-5 md:grid-cols-[minmax(0,1fr)_280px]">
      <div className="rounded-lg border border-gray-700 bg-gray-900/40 p-5 space-y-4 min-w-0">{children}</div>
      {about}
    </div>
  )
}

function About({ intro, points }: { intro: string; points: string[] }) {
  return (
    <aside className="rounded-lg border border-gray-700 bg-gray-900/40 p-5 text-sm self-start md:self-stretch" data-testid="about-step">
      <h3 className="flex items-center gap-2 font-semibold text-gray-100">
        <Info className="w-5 h-5 text-blue-400" aria-hidden /> About this step
      </h3>
      <p className="mt-2 text-gray-300">{intro}</p>
      <ul className="mt-3 space-y-2 list-disc pl-5 text-gray-400 marker:text-gray-500">
        {points.map((p) => (
          <li key={p}>{p}</li>
        ))}
      </ul>
    </aside>
  )
}

function Field({ id, label, error, children }: { id: string; label: string; error?: string; children: ReactNode }) {
  return (
    <div>
      <label className={labelClass} htmlFor={id}>
        {label}
      </label>
      {children}
      <FieldError id={`${id}-error`} text={error} />
    </div>
  )
}

function FieldError({ id, text }: { id: string; text?: string }) {
  return text ? (
    <p id={id} className="mt-1 text-xs text-red-400" data-testid="field-error">
      {text}
    </p>
  ) : null
}
