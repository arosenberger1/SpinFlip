import { useState, type ReactNode } from 'react'
import { Info, Trash2, User, Users, type LucideIcon } from 'lucide-react'
import type { AgentView, Team, TeamView } from '@shared/types'
import { apiDelete, apiPatch, apiPost, errorMessage } from '@web/api'
import TeamModal, { ModalError, TeamModalSection } from './TeamModal'
import { dangerButton, inputClass, secondaryButton } from './Modal'

interface Props {
  /** The team to edit, or undefined to create one (+ Team). */
  team?: TeamView
  agents: AgentView[]
  disabled: boolean
  onClose: () => void
  /** Called after a save or delete, with the saved team (null after a delete). */
  onSaved: (team: Team | null) => void
}

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })

function Stat({ Icon, label, value }: { Icon: LucideIcon; label: string; value: string }) {
  return (
    <div className="flex-1 min-w-0 flex items-center gap-3 px-4 py-3">
      <Icon className="w-6 h-6 shrink-0 text-blue-400" aria-hidden />
      <div className="min-w-0">
        <div className="text-xs text-gray-400">{label}</div>
        <div className="font-semibold text-gray-100 truncate" data-stat={label.toLowerCase()}>
          {value}
        </div>
      </div>
    </div>
  )
}

/** One label/value row of the details table. */
function Row({ label, htmlFor, required, children }: { label: string; htmlFor?: string; required?: boolean; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[10rem_1fr] border-b border-gray-700 last:border-b-0">
      <div className="px-4 py-3 text-sm text-gray-200 border-r border-gray-700">
        {htmlFor ? <label htmlFor={htmlFor}>{label}</label> : label}
        {required && <span className="text-red-400"> *</span>}
      </div>
      <div className="px-3 py-2 flex items-center text-sm text-gray-300 min-w-0">{children}</div>
    </div>
  )
}

/**
 * A team's details, with Delete. In create mode (+ Team) only
 * the name and description are asked for; members and the lead are chosen
 * afterwards in the Members modal.
 */
export default function TeamSettingsModal({ team, agents, disabled, onClose, onSaved }: Props) {
  const [name, setName] = useState(team?.name ?? '')
  const [description, setDescription] = useState(team?.description ?? '')
  const [lead, setLead] = useState(team?.leadAgentId ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)

  const members = team ? team.agentIds.map((id) => agents.find((a) => a.id === id)).filter((a): a is AgentView => !!a) : []
  const leadName = (id: string | undefined) => {
    const a = agents.find((x) => x.id === id)
    return a ? a.label || a.name : 'None'
  }
  const now = JSON.stringify([name, description, lead])
  const initial = JSON.stringify([team?.name ?? '', team?.description ?? '', team?.leadAgentId ?? ''])
  const canSave = !disabled && !!name.trim() && (!team || now !== initial)

  async function save() {
    setBusy(true)
    setError('')
    try {
      const saved = team
        ? await apiPatch<Team>(`/api/teams/${team.id}`, {
            name,
            description: description || null,
            leadAgentId: lead || null,
          })
        : await apiPost<Team>('/api/teams', { name, description: description || undefined })
      onSaved(saved)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function remove() {
    if (!team) return
    setBusy(true)
    try {
      await apiDelete(`/api/teams/${team.id}`)
      onSaved(null)
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  const deleteControls =
    team &&
    (confirmDelete ? (
      <span className="flex flex-wrap items-center gap-2 text-sm" data-testid="confirm-delete">
        Delete this team? Its messages are kept.
        <button type="button" className={dangerButton} disabled={busy || disabled} onClick={() => void remove()}>
          Delete team
        </button>
        <button type="button" className={secondaryButton} onClick={() => setConfirmDelete(false)}>
          Cancel
        </button>
      </span>
    ) : (
      <button
        type="button"
        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-sm text-sm font-medium border border-red-500/60 bg-red-500/10 text-red-400 hover:bg-red-500/20 disabled:opacity-40"
        disabled={disabled}
        onClick={() => setConfirmDelete(true)}
      >
        <Trash2 className="w-4 h-4" /> Delete
      </button>
    ))

  return (
    <TeamModal
      Icon={Users}
      title={team ? 'Team settings' : 'New team'}
      subtitle={team ? `Details for ${team.name}.` : 'Name the team. Add members afterwards from the members icon.'}
      onClose={onClose}
      onSave={() => void save()}
      canSave={canSave}
      busy={busy}
      saveLabel={team ? 'Save' : 'Create team'}
      footerLeft={deleteControls}
      notice={<ModalError text={error} />}
      testId="team-settings-modal"
    >
      {team && (
        <div className="flex divide-x divide-gray-700 rounded-lg border border-gray-700 bg-gray-900/40" data-testid="team-summary">
          <Stat Icon={Users} label="Members" value={String(team.agentIds.length)} />
          <Stat Icon={User} label="Lead" value={leadName(team.leadAgentId)} />
        </div>
      )}

      <TeamModalSection Icon={Info} title="Team details" help="Core team information.">
        <div className="rounded-lg border border-gray-700">
          <Row label="Team name" htmlFor="team-name" required>
            <input
              id="team-name"
              className={inputClass}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="lowercase-with-hyphens"
              required
              autoFocus={!team}
            />
          </Row>
          <Row label="Description" htmlFor="team-description">
            <textarea id="team-description" rows={2} className={inputClass} value={description} onChange={(e) => setDescription(e.target.value)} />
          </Row>
          {team && (
            <>
              <Row label="Team lead" htmlFor="team-lead">
                <select id="team-lead" className={inputClass} value={lead} onChange={(e) => setLead(e.target.value)}>
                  <option value="">None</option>
                  {members.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.label || a.name}
                    </option>
                  ))}
                </select>
              </Row>
              <Row label="Created">
                <span data-testid="team-created">{when(team.createdAt)}</span>
              </Row>
              <Row label="Updated">
                <span data-testid="team-updated">{when(team.updatedAt)}</span>
              </Row>
            </>
          )}
        </div>
      </TeamModalSection>
    </TeamModal>
  )
}
