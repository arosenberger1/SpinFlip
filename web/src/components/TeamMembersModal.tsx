import { useMemo, useState } from 'react'
import { Filter, Search, Star, UserCog, Users } from 'lucide-react'
import type { AgentView, Team, TeamView } from '@shared/types'
import { MAX_ROLE_CHARS, MAX_TEAM_SIZE } from '@shared/constants'
import { apiPatch, errorMessage } from '@web/api'
import { StatusPill } from './AgentStatus'
import AgentAvatar from './AgentAvatar'
import TeamModal, { ModalError } from './TeamModal'
import { inputClass, primaryButton, secondaryButton } from './Modal'

type Show = 'all' | 'in' | 'out'

interface Props {
  team: TeamView
  agents: AgentView[]
  /** Every team, to name the team an agent would move from. */
  teams: Team[]
  onClose: () => void
  onSaved: () => void
}

/** The roles of `members` only, trimmed, without empty ones: what Save sends. */
function cleanRoles(roles: Record<string, string>, members: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const id of members) {
    const r = roles[id]?.trim()
    if (r) out[id] = r
  }
  return out
}

/**
 * Choose a team's members, its lead and each member's role. Every
 * agent is listed; a tick makes it a member, the star makes it the lead.
 * Agents from other teams move after one confirmation, and members,
 * lead and roles are saved in one request.
 */
export default function TeamMembersModal({ team, agents, teams, onClose, onSaved }: Props) {
  const [members, setMembers] = useState<string[]>(team.agentIds)
  const [lead, setLead] = useState(team.leadAgentId ?? '')
  const [roles, setRoles] = useState<Record<string, string>>(team.roles ?? {})
  const [query, setQuery] = useState('')
  const [show, setShow] = useState<Show>('all')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirmMove, setConfirmMove] = useState(false)

  const full = members.length >= MAX_TEAM_SIZE
  const teamName = (id: string) => teams.find((t) => t.id === id)?.name ?? 'another team'
  const moves = agents.filter((a) => members.includes(a.id) && a.teamId && a.teamId !== team.id)
  const moveText = moves.map((a) => `${a.label || a.name} from ${teamName(a.teamId!)}`).join(' and ')

  const initial = JSON.stringify([team.agentIds, team.leadAgentId ?? '', cleanRoles(team.roles ?? {}, team.agentIds)])
  const changed = JSON.stringify([members, lead, cleanRoles(roles, members)]) !== initial

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase()
    return agents.filter((a) => {
      const member = members.includes(a.id)
      if (show === 'in' && !member) return false
      if (show === 'out' && member) return false
      if (!q) return true
      return [a.label ?? '', a.name, roles[a.id] ?? ''].some((s) => s.toLowerCase().includes(q))
    })
  }, [agents, members, roles, query, show])

  const toggle = (id: string) => {
    setConfirmMove(false)
    if (members.includes(id)) {
      setMembers((m) => m.filter((x) => x !== id))
      if (lead === id) setLead('')
      setRoles(({ [id]: _dropped, ...rest }) => rest)
    } else if (!full) setMembers((m) => [...m, id])
  }

  async function save(move = false) {
    if (moves.length && !move) {
      setConfirmMove(true)
      return
    }
    setConfirmMove(false)
    setBusy(true)
    setError('')
    try {
      // One request, so members, lead and roles can't half-save.
      await apiPatch<Team>(`/api/teams/${team.id}`, { agentIds: members, leadAgentId: lead || null, roles: cleanRoles(roles, members), move })
      onSaved()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <TeamModal
      Icon={UserCog}
      title="Team members"
      subtitle={`Choose who is in ${team.name}, its lead and each member's role.`}
      onClose={onClose}
      onSave={() => void save()}
      canSave={changed}
      busy={busy}
      testId="team-members-modal"
      notice={
        confirmMove ? (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-sm" data-testid="confirm-move">
            <span className="flex-1">
              Move {moveText} to {team.name}? An agent can be in one team.
            </span>
            <button type="button" className={primaryButton} disabled={busy} onClick={() => void save(true)}>
              Move
            </button>
            <button type="button" className={secondaryButton} onClick={() => setConfirmMove(false)}>
              Cancel
            </button>
          </div>
        ) : (
          <ModalError text={error} />
        )
      }
    >
      <div className="rounded-lg border border-gray-700">
        <div className="flex flex-wrap items-center gap-3 px-4 py-3 border-b border-gray-700">
          <Users className="w-5 h-5 text-blue-400" aria-hidden />
          <h3 className="font-semibold text-gray-100">
            Members{' '}
            <span className="font-normal text-gray-400" data-testid="member-count">
              ({members.length} of {agents.length})
            </span>
          </h3>
          <div className="ml-auto flex items-center gap-2">
            <label className="relative">
              <Search className="absolute left-2 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-500" aria-hidden />
              <input
                className={`${inputClass} pl-8 w-48`}
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search members…"
                aria-label="Search members"
              />
            </label>
            <label className="relative">
              <Filter className="absolute left-2 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-500" aria-hidden />
              <select
                id="member-filter"
                className={`${inputClass} pl-8 w-40`}
                value={show}
                onChange={(e) => setShow(e.target.value as Show)}
                aria-label="Filter"
              >
                <option value="all">All agents</option>
                <option value="in">In team</option>
                <option value="out">Not in team</option>
              </select>
            </label>
          </div>
        </div>
        {full && (
          <p className="px-4 py-2 text-xs text-amber-400 border-b border-gray-700" data-testid="team-full">
            A team has at most {MAX_TEAM_SIZE} members. Untick one to add another.
          </p>
        )}
        {agents.length === 0 ? (
          <p className="p-4 text-sm text-gray-500">No agents yet.</p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-gray-400 border-b border-gray-700">
                <th className="w-10 px-4 py-2">
                  <span className="sr-only">Member</span>
                </th>
                <th className="px-2 py-2 font-medium">Display name</th>
                <th className="px-2 py-2 font-medium">Name</th>
                <th className="px-2 py-2 font-medium">Role</th>
                <th className="px-2 py-2 font-medium">Status</th>
                <th className="px-4 py-2 font-medium text-center">Lead</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-700">
              {rows.map((a) => {
                const member = members.includes(a.id)
                const isLead = lead === a.id
                const display = a.label || a.name
                return (
                  <tr key={a.id} data-member-row={a.name} className={!member && full ? 'opacity-50' : ''}>
                    <td className="px-4 py-2">
                      <input
                        type="checkbox"
                        className="w-4 h-4 accent-blue-500"
                        checked={member}
                        disabled={!member && full}
                        onChange={() => toggle(a.id)}
                        aria-label={`${display} is a member`}
                        data-agent={a.name}
                      />
                    </td>
                    <td className="px-2 py-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <AgentAvatar agent={a} size="sm" />
                        <span className="font-semibold truncate">{display}</span>
                        {a.teamId && a.teamId !== team.id && (
                          <span className="shrink-0 text-xs text-amber-400" data-testid="in-team">
                            (in {teamName(a.teamId)})
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-2 py-2 text-gray-400">{a.name}</td>
                    <td className="px-2 py-2">
                      <input
                        className={`${inputClass} w-36 placeholder:text-gray-500 placeholder:italic`}
                        value={roles[a.id] ?? ''}
                        disabled={!member}
                        maxLength={MAX_ROLE_CHARS}
                        placeholder={member ? 'No role' : ''}
                        onChange={(e) => setRoles((r) => ({ ...r, [a.id]: e.target.value }))}
                        aria-label={`Role of ${display}`}
                        data-role={a.name}
                      />
                    </td>
                    <td className="px-2 py-2">
                      <StatusPill status={a.status} />
                    </td>
                    <td className="px-4 py-2 text-center">
                      <button
                        type="button"
                        className="p-1 rounded-sm disabled:opacity-30 disabled:cursor-not-allowed"
                        disabled={!member}
                        onClick={() => setLead(isLead ? '' : a.id)}
                        aria-pressed={isLead}
                        aria-label={`Make ${display} the lead`}
                        title={isLead ? 'Team lead (click to clear)' : 'Make lead'}
                        data-lead={a.name}
                      >
                        <Star className={`w-5 h-5 ${isLead ? 'fill-amber-400 text-amber-400' : 'text-gray-500'}`} />
                      </button>
                    </td>
                  </tr>
                )
              })}
              {rows.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-4 py-3 text-gray-500">
                    No agents match.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
      </div>
    </TeamModal>
  )
}
