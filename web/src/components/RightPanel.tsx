import { Fragment, useState } from 'react'
import { Brain, CalendarClock, History, Inbox, MessagesSquare, PanelRightClose, PanelRightOpen, Settings, type LucideIcon } from 'lucide-react'
import type { AgentView, TeamView } from '@shared/types'
import { loadSetting, saveSetting } from '@web/lib/storage'
import InboxPanel, { useUnreadCount } from './InboxPanel'
import TeamLogPanel from './TeamLogPanel'
import AuditPanel from './AuditPanel'
import SettingsPanel from './SettingsPanel'
import SchedulesPanel from './SchedulesPanel'
import MemoryPanel from './MemoryPanel'

type Tab = 'inbox' | 'log' | 'audit' | 'schedules' | 'memory' | 'settings'

const COLLAPSED_KEY = 'spinflip.rightPanelCollapsed'
const TABS: { id: Tab; label: string; Icon: LucideIcon; needs?: 'team' | 'agent' }[] = [
  { id: 'inbox', label: 'Inbox', Icon: Inbox },
  { id: 'log', label: 'Team log', Icon: MessagesSquare, needs: 'team' },
  { id: 'audit', label: 'Audit', Icon: History, needs: 'team' },
  { id: 'schedules', label: 'Schedules', Icon: CalendarClock },
  { id: 'memory', label: 'Memory', Icon: Brain, needs: 'agent' },
  { id: 'settings', label: 'Settings', Icon: Settings },
]
const NEEDS_HINT = { team: 'select a team', agent: "open an agent's terminal" }
const railButton = 'p-1 rounded-sm text-gray-400 hover:text-gray-100 hover:bg-gray-700'

/**
 * Inbox, team log, audit, schedules, memory and settings, as tabs.
 * Team tabs need a selected team; Memory needs an open agent terminal.
 * The drawer collapses to a narrow bar of tab icons; clicking an icon expands
 * it on that tab. The collapsed state is remembered per browser.
 */
export default function RightPanel({
  agents,
  teams,
  team,
  activeAgent,
  disabled,
}: {
  agents: AgentView[]
  teams: TeamView[]
  team: TeamView | null
  /** The agent whose terminal is open: the Memory tab shows its checkpoints. */
  activeAgent: AgentView | null
  disabled: boolean
}) {
  const [tab, setTab] = useState<Tab>('inbox')
  const [collapsed, setCollapsedState] = useState(() => loadSetting(COLLAPSED_KEY) === '1')
  // Clicking the Inbox tab always returns to the message list (e.g. from an open message).
  const [inboxKey, setInboxKey] = useState(0)
  const unread = useUnreadCount()
  const off = (needs?: 'team' | 'agent') => (needs === 'team' && !team) || (needs === 'agent' && !activeAgent)
  const current: Tab = off(TABS.find((t) => t.id === tab)?.needs) ? 'inbox' : tab
  const setCollapsed = (c: boolean) => {
    setCollapsedState(c)
    saveSetting(COLLAPSED_KEY, c ? '1' : null)
  }
  const choose = (t: Tab) => {
    setTab(t)
    if (t === 'inbox') setInboxKey((k) => k + 1)
    setCollapsed(false)
  }
  const badge = unread.count > 0 ? `${unread.count}${unread.more ? '+' : ''}` : null

  if (collapsed) {
    return (
      <aside className="w-11 shrink-0 border-l border-sidebar-border bg-surface flex flex-col items-center gap-1 py-2" data-right-panel="collapsed">
        <button type="button" className={`${railButton} mb-1`} onClick={() => setCollapsed(false)} aria-label="Expand panel" title="Expand panel">
          <PanelRightOpen className="w-4 h-4" />
        </button>
        {TABS.map(({ id, label, Icon, needs }) => {
          const disabledTab = off(needs)
          return (
            <button
              key={id}
              type="button"
              className={`relative p-2 rounded-sm disabled:opacity-40 disabled:hover:bg-transparent ${current === id ? 'text-gray-100 bg-gray-700/60' : 'text-gray-400 hover:text-gray-100 hover:bg-gray-700'}`}
              onClick={() => choose(id)}
              disabled={disabledTab}
              aria-label={label}
              title={disabledTab && needs ? `${label}: ${NEEDS_HINT[needs]}` : label}
              data-panel-tab={id}
            >
              <Icon className="w-4 h-4" />
              {id === 'inbox' && badge && (
                <span
                  className="absolute -top-0.5 -right-0.5 min-w-4 px-1 rounded-full bg-blue-600 text-[10px] leading-4 text-white text-center"
                  data-testid="unread-badge"
                >
                  {badge}
                </span>
              )}
            </button>
          )
        })}
      </aside>
    )
  }

  // Six tabs don't fit with labels: the selected one shows its label, set off by
  // dividers; the rest are icons with tooltips.
  const tabClass = (t: Tab) =>
    `h-full inline-flex items-center justify-center gap-1.5 px-2.5 text-sm whitespace-nowrap border-b-2 disabled:opacity-40 ${
      current === t ? 'flex-1 border-blue-500 text-gray-100' : 'border-transparent text-gray-400 hover:text-gray-200'
    }`
  const divider = <span className="self-center w-px h-6 bg-gray-700 shrink-0" aria-hidden data-testid="tab-divider" />
  return (
    <aside className="w-96 shrink-0 border-l border-sidebar-border bg-surface flex flex-col" data-right-panel="expanded">
      <div className="h-14 shrink-0 flex items-stretch border-b border-sidebar-border" role="tablist">
        {TABS.map(({ id, label, Icon, needs }, i) => (
          <Fragment key={id}>
            {i > 0 && (current === id || current === TABS[i - 1].id) && divider}
            <button
              type="button"
              className={tabClass(id)}
              onClick={() => choose(id)}
              disabled={off(needs)}
              title={off(needs) && needs ? `${label}: ${NEEDS_HINT[needs]}` : label}
              aria-label={label}
              data-panel-tab={id}
            >
              <Icon className="w-4 h-4 shrink-0" /> {current === id && label}
              {id === 'inbox' && badge && (
                <span className="px-1.5 rounded-full bg-blue-600 text-xs text-white" data-testid="unread-badge">
                  {badge}
                </span>
              )}
            </button>
          </Fragment>
        ))}
        {divider}
        <button
          type="button"
          className={`${railButton} self-center mx-1.5`}
          onClick={() => setCollapsed(true)}
          aria-label="Collapse panel"
          title="Collapse panel"
        >
          <PanelRightClose className="w-4 h-4" />
        </button>
      </div>
      {current === 'inbox' && <InboxPanel key={inboxKey} agents={agents} teams={teams} unread={unread} />}
      {current === 'log' && team && <TeamLogPanel key={team.id} team={team} />}
      {current === 'audit' && team && <AuditPanel key={team.id} team={team} />}
      {current === 'schedules' && <SchedulesPanel agents={agents} disabled={disabled} />}
      {current === 'memory' && activeAgent && <MemoryPanel key={activeAgent.id} agent={activeAgent} />}
      {current === 'settings' && <SettingsPanel disabled={disabled} />}
    </aside>
  )
}
