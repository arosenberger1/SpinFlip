import { useState } from 'react'
import type { AgentView, TeamView } from '@shared/types'
import { apiDelete, apiPost, errorMessage } from '@web/api'
import { usePoll } from '@web/hooks/usePoll'
import { useToast } from '@web/contexts/ToastContext'
import { loadSetting, saveSetting } from '@web/lib/storage'
import AgentSidebar from './AgentSidebar'
import AppHeader from './AppHeader'
import TeamSettingsModal from './TeamSettingsModal'
import TeamMembersModal from './TeamMembersModal'
import AgentCard from './AgentCard'
import AgentFormDialog from './AgentFormDialog'
import TerminalTabs from './TerminalTabs'
import RightPanel from './RightPanel'

const TEAM_KEY = 'spinflip.selectedTeam'

/**
 * The main layout: a header over the left menu (agent
 * cards grouped by team) and the terminal tabs; the right panel (inbox, logs,
 * schedules, settings) runs full height beside them. Desktop only.
 */
export default function Workspace({ editingDisabled }: { editingDisabled: boolean }) {
  const teamsPoll = usePoll<{ teams: TeamView[] }>('/api/teams')
  const agentsPoll = usePoll<{ agents: AgentView[] }>('/api/agents')
  const teams = teamsPoll.data?.teams ?? []
  const agents = agentsPoll.data?.agents ?? []

  const [teamId, setTeamId] = useState<string | null>(() => loadSetting(TEAM_KEY))
  const selectTeam = (id: string | null) => {
    setTeamId(id)
    saveSetting(TEAM_KEY, id)
  }
  const team = teams.find((t) => t.id === teamId) ?? null
  const [teamDialog, setTeamDialog] = useState<{ team?: TeamView } | null>(null)
  const [membersTeam, setMembersTeam] = useState<TeamView | null>(null)
  const [agentDialog, setAgentDialog] = useState<{ agent?: AgentView } | null>(null)
  const [terminals, setTerminals] = useState<string[]>([])
  const [activeTerminal, setActiveTerminal] = useState<string | null>(null)
  // Bumped whenever the operator asks for a terminal, to put the cursor in it.
  const [focusRequest, setFocusRequest] = useState(0)
  const { addToast } = useToast()

  const refreshAll = () => Promise.all([teamsPoll.refresh(), agentsPoll.refresh()])

  /** Run a lifecycle call, report problems, and refresh. */
  const lifecycle = (agent: AgentView, verb: 'wake' | 'hibernate' | 'restart', body?: object) => async () => {
    try {
      const r = await apiPost<{ status: string }>(`/api/agents/${agent.id}/${verb}`, body)
      if (r.status === 'needs-attention') {
        addToast({
          type: 'warning',
          title: `${agent.name} needs attention`,
          message: 'Open its terminal: the CLI may be waiting for a trust prompt or a login, or its start prompt may still need Enter.',
        })
      }
    } catch (err) {
      addToast({ type: 'error', title: `Could not ${verb} ${agent.name}`, message: errorMessage(err) })
    } finally {
      await refreshAll()
    }
  }
  /** Open (or switch to) an agent's terminal tab and put the cursor in it. */
  const openTerminal = (name: string) => {
    setTerminals((t) => (t.includes(name) ? t : [...t, name]))
    setActiveTerminal(name)
    setFocusRequest((n) => n + 1)
  }
  /**
   * Wake or restart from the card: open the terminal right away so the CLI is
   * seen booting. The status poll is nudged so the tab attaches as soon as the
   * session exists, not when the call (which waits for readiness) returns.
   */
  const wakeAndOpen = (agent: AgentView, verb: 'wake' | 'restart', body?: object) => {
    openTerminal(agent.name)
    const nudge = setTimeout(() => void agentsPoll.refresh(), 500)
    return lifecycle(agent, verb, body)().finally(() => clearTimeout(nudge))
  }

  return (
    <div className="flex-1 min-h-0 flex">
      <div className="flex-1 min-w-0 flex flex-col">
        <AppHeader onCreateAgent={() => setAgentDialog({})} onCreateTeam={() => setTeamDialog({})} disabled={editingDisabled} />
        <div className="flex-1 min-h-0 flex">
          <AgentSidebar
            teams={teams}
            agents={agents}
            selectedId={team?.id ?? null}
            onSelect={selectTeam}
            onTeamSettings={(t) => setTeamDialog({ team: t })}
            onTeamMembers={setMembersTeam}
            disabled={editingDisabled}
            renderCard={(a, inTeam) => (
              <AgentCard
                agent={a}
                isLead={!!inTeam && inTeam.leadAgentId === a.id}
                disabled={editingDisabled}
                onWake={(dir) => wakeAndOpen(a, 'wake', dir ? { workingDirectory: dir } : undefined)}
                onHibernate={(summary) => lifecycle(a, 'hibernate', summary ? undefined : { summary: false })()}
                onRestart={() => wakeAndOpen(a, 'restart')}
                onOpenTerminal={() => openTerminal(a.name)}
                onEdit={() => setAgentDialog({ agent: a })}
                onDismissAttention={async () => {
                  try {
                    await apiDelete(`/api/agents/${a.id}/attention`)
                  } catch (err) {
                    addToast({ type: 'error', title: `Could not dismiss ${a.name}'s warning`, message: errorMessage(err) })
                  } finally {
                    await refreshAll()
                  }
                }}
              />
            )}
          />
          <main className="flex-1 min-w-0 flex flex-col">
            <TerminalTabs
              tabs={terminals}
              active={activeTerminal}
              focusRequest={focusRequest}
              onSelect={openTerminal}
              statusOf={(name) => agents.find((a) => a.name === name)?.status}
              onClose={(name) => {
                const rest = terminals.filter((t) => t !== name)
                setTerminals(rest)
                if (activeTerminal === name) setActiveTerminal(rest[rest.length - 1] ?? null)
              }}
            />
          </main>
        </div>
      </div>
      <RightPanel agents={agents} teams={teams} team={team} activeAgent={agents.find((a) => a.name === activeTerminal) ?? null} disabled={editingDisabled} />

      {agentDialog && (
        <AgentFormDialog
          agent={agentDialog.agent}
          team={agentDialog.agent ? undefined : team}
          teams={teams}
          agents={agents}
          disabled={editingDisabled}
          onClose={() => setAgentDialog(null)}
          onSaved={() => {
            setAgentDialog(null)
            void refreshAll()
          }}
        />
      )}
      {membersTeam && (
        <TeamMembersModal
          team={membersTeam}
          agents={agents}
          teams={teams}
          onClose={() => setMembersTeam(null)}
          onSaved={() => {
            setMembersTeam(null)
            void refreshAll()
          }}
        />
      )}
      {teamDialog && (
        <TeamSettingsModal
          team={teamDialog.team}
          agents={agents}
          disabled={editingDisabled}
          onClose={() => setTeamDialog(null)}
          onSaved={(saved) => {
            setTeamDialog(null)
            if (saved) selectTeam(saved.id)
            else if (teamDialog.team?.id === teamId) selectTeam(null)
            void refreshAll()
          }}
        />
      )}
    </div>
  )
}
