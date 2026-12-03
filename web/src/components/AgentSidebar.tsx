import { useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, Layers, Settings, UserCog, Users } from 'lucide-react'
import type { AgentView, TeamView } from '@shared/types'
import { MAX_TEAM_SIZE } from '@shared/constants'
import { loadSetting, saveSetting } from '@web/lib/storage'

interface Props {
  teams: TeamView[]
  agents: AgentView[]
  /** Selected team id (drives the Team log and Audit tabs), or null. */
  selectedId: string | null
  onSelect: (id: string) => void
  /** The two team modals. */
  onTeamSettings: (team: TeamView) => void
  onTeamMembers: (team: TeamView) => void
  renderCard: (agent: AgentView, team: TeamView | null) => ReactNode
  disabled: boolean
}

const COLLAPSED_KEY = 'spinflip.collapsedGroups'
export const UNASSIGNED = 'unassigned'

function loadCollapsed(): Set<string> {
  try {
    const v = JSON.parse(loadSetting(COLLAPSED_KEY) ?? '[]')
    return new Set(Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

/** A team's members, lead first, then in the team's own order. */
export function membersLeadFirst(team: TeamView, agents: AgentView[]): AgentView[] {
  const byId = new Map(agents.map((a) => [a.id, a]))
  const ids = team.leadAgentId ? [team.leadAgentId, ...team.agentIds.filter((id) => id !== team.leadAgentId)] : team.agentIds
  return ids.map((id) => byId.get(id)).filter((a): a is AgentView => !!a)
}

const iconButton = 'p-1 rounded-sm text-gray-400 hover:text-gray-100 hover:bg-sidebar-hover disabled:opacity-40 disabled:hover:bg-transparent'

/**
 * The left menu: agent cards grouped under their team (lead first), plus an
 * "Unassigned" group for agents in no team. Each group collapses; the state is
 * remembered per browser. An agent is in at most one team, so it shows once.
 */
export default function AgentSidebar({ teams, agents, selectedId, onSelect, onTeamSettings, onTeamMembers, renderCard, disabled }: Props) {
  const [collapsed, setCollapsed] = useState<Set<string>>(loadCollapsed)
  const toggle = (key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      saveSetting(COLLAPSED_KEY, JSON.stringify([...next]))
      return next
    })
  }
  const assigned = new Set(teams.flatMap((t) => t.agentIds))
  const unassigned = agents.filter((a) => !assigned.has(a.id))

  const group = (key: string, title: string, members: AgentView[], team: TeamView | null, extra?: ReactNode) => {
    const open = !collapsed.has(key)
    const Chevron = open ? ChevronDown : ChevronRight
    const GroupIcon = team ? Users : Layers
    const selected = team && team.id === selectedId
    return (
      <section key={key} data-group={key}>
        <div
          className={`group flex items-center gap-1 rounded-lg border ${selected ? 'border-blue-500/30 bg-sidebar-active' : 'border-transparent hover:bg-sidebar-hover'}`}
          data-selected={selected ? '' : undefined}
        >
          <button
            type="button"
            className="flex-1 min-w-0 flex items-center gap-2 pl-2.5 pr-1 py-2 text-left"
            aria-expanded={open}
            onClick={() => {
              toggle(key)
              if (team) onSelect(team.id)
            }}
            data-team={team?.name}
            title={team?.description || undefined}
          >
            <Chevron className="w-4 h-4 shrink-0 text-gray-400" />
            <GroupIcon className="w-[18px] h-[18px] shrink-0 text-blue-400" aria-hidden data-testid="group-icon" />
            <span className="truncate font-semibold">{title}</span>
          </button>
          {extra}
          <span
            className="mr-2.5 min-w-7 px-2 rounded-full border border-blue-500/25 bg-blue-500/10 text-xs leading-5 text-center font-medium text-blue-400 tabular-nums"
            data-testid="group-count"
          >
            {team ? `${team.agentIds.length}/${MAX_TEAM_SIZE}` : members.length}
          </span>
        </div>
        {open && (
          <div className="mt-1 mb-2 ml-2 space-y-2">
            {members.length ? (
              members.map((a) => <div key={a.id}>{renderCard(a, team)}</div>)
            ) : (
              <p className="px-2 text-xs text-gray-500">{team ? 'No members yet.' : 'None.'}</p>
            )}
          </div>
        )}
      </section>
    )
  }

  return (
    <aside className="w-80 shrink-0 border-r border-sidebar-border bg-sidebar-bg flex flex-col">
      <nav className="flex-1 overflow-y-auto custom-scrollbar p-2 space-y-1.5" aria-label="Agents by team">
        {agents.length === 0 && teams.length === 0 && <p className="px-2 py-1 text-sm text-gray-500">No agents yet. Create one to get started.</p>}
        {teams.map((t) =>
          group(
            t.id,
            t.name,
            membersLeadFirst(t, agents),
            t,
            <span className="flex items-center" data-testid="team-icons">
              {/* Always visible. Settings and Members edit teams.json, so they follow `disabled`. */}
              <button
                type="button"
                className={iconButton}
                disabled={disabled}
                onClick={() => onTeamSettings(t)}
                aria-label={`Team settings ${t.name}`}
                title="Team settings"
              >
                <Settings className="w-4 h-4" />
              </button>
              <button
                type="button"
                className={iconButton}
                disabled={disabled}
                onClick={() => onTeamMembers(t)}
                aria-label={`Team members ${t.name}`}
                title="Team members"
              >
                <UserCog className="w-4 h-4" />
              </button>
            </span>,
          ),
        )}
        {group(UNASSIGNED, 'Unassigned', unassigned, null)}
      </nav>
    </aside>
  )
}
