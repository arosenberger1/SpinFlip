import { useState } from 'react'
import { AlertTriangle, ChevronDown, Crown, Loader2, Mail, Moon, Power, RotateCcw, Settings, X } from 'lucide-react'
import type { AgentView } from '@shared/types'
import { HAS_SESSION, NEEDS_RESTART } from '@web/lib/agent-ui'
import AgentAvatar from './AgentAvatar'
import { ActivityIndicator, StatusPill } from './AgentStatus'

interface Props {
  agent: AgentView
  isLead: boolean
  disabled: boolean
  onWake: (workingDirectory?: string) => Promise<void>
  /** Hibernate; `summary` false skips the checkpoint (Hibernate without summary). */
  onHibernate: (summary: boolean) => Promise<void>
  onRestart: () => Promise<void>
  /** Open or focus the agent's terminal tab; called on a card click. */
  onOpenTerminal: () => void
  onEdit: () => void
  /** Dismiss the attention flag. */
  onDismissAttention: () => Promise<void>
}

const btn = 'inline-flex items-center gap-1.5 px-2 py-1.5 rounded-md text-xs font-medium border disabled:opacity-40 disabled:cursor-not-allowed'
/** Outlined secondary actions (Edit, Hibernate, Restart). */
const action = `${btn} border-gray-700 bg-gray-800 text-gray-200 hover:bg-sidebar-hover`
/** The filled primary action (Wake). */
const primaryAction = `${btn} border-blue-600 bg-blue-600 text-white hover:bg-blue-500 hover:border-blue-500`

/**
 * One agent: avatar, name, status pill, role,
 * provider and model, unread envelope, context bar, actions and the activity
 * indicator.
 * Clicking the card (anywhere but its buttons and input) opens or focuses the
 * agent's terminal tab; for a hibernated agent the tab says there is no session.
 */
export default function AgentCard({ agent, isLead, disabled, onWake, onHibernate, onRestart, onOpenTerminal, onEdit, onDismissAttention }: Props) {
  const [busy, setBusy] = useState<string | null>(null)
  const [showDir, setShowDir] = useState(false)
  const [hibernateMenu, setHibernateMenu] = useState(false)
  const [dir, setDir] = useState('')
  const display = agent.label || agent.name
  const run = (what: string, fn: () => Promise<void>) => async () => {
    setBusy(what)
    try {
      await fn()
    } finally {
      setBusy(null)
    }
  }
  const hasSession = HAS_SESSION.includes(agent.status)
  // What the CLI's status line last reported (null without a session or before the first report).
  const live = agent.live
  const model = live?.model || agent.model
  const pct = live?.contextPct
  // With memory on, an online agent's Hibernate saves a checkpoint first; the plain one is in the dropdown.
  const withSummary = agent.status === 'online' && agent.effectiveContext.memory.enabled
  const saving = !!agent.checkpointPending

  return (
    <div
      className="rounded-xl border border-gray-700 bg-gray-800 shadow-sm p-3 flex flex-col gap-3 cursor-pointer hover:border-gray-600 hover:bg-sidebar-hover"
      data-agent-card={agent.name}
      role="button"
      tabIndex={0}
      aria-label={`Open terminal for ${display}`}
      onClick={(e) => {
        if (!(e.target as HTMLElement).closest('button, input')) onOpenTerminal()
      }}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault()
          onOpenTerminal()
        }
      }}
    >
      <div className="flex items-start gap-3">
        <AgentAvatar agent={agent} square />
        <div className="flex-1 min-w-0 space-y-1">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="text-base font-semibold leading-6 truncate" title={agent.name} data-testid="agent-name">
              {display}
            </span>
            {isLead && (
              <span className="shrink-0" title="Team lead">
                <Crown className="w-3.5 h-3.5 text-amber-400" />
              </span>
            )}
            <span className="shrink-0 h-4 w-px bg-gray-600" aria-hidden />
            <StatusPill status={agent.status} />
          </div>
          <div className="flex items-center gap-1.5 min-w-0">
            {agent.role && (
              // The member's free-text role in its team.
              <>
                <span
                  className="min-w-0 max-w-28 shrink truncate px-2 rounded-md border border-blue-500/60 bg-blue-500/10 text-[11px] font-medium leading-[18px] text-blue-400"
                  title={`Role: ${agent.role}`}
                  data-testid="role"
                >
                  {agent.role}
                </span>
                <span className="shrink-0 h-3.5 w-px bg-gray-600" aria-hidden />
              </>
            )}
            <span className="min-w-0 text-xs text-gray-400 truncate" data-testid="model">
              {agent.provider}
              {model ? ` · ${model}` : ''}
            </span>
          </div>
        </div>
        <span
          className={`relative shrink-0 mt-0.5 mr-1 ${agent.unread > 0 ? 'text-gray-100' : 'text-gray-500'}`}
          title={agent.unread > 0 ? `${agent.unread} unread` : 'No unread messages'}
          aria-label={agent.unread > 0 ? `${agent.unread} unread` : 'No unread messages'}
        >
          <Mail className="w-5 h-5" aria-hidden />
          {agent.unread > 0 && (
            <span
              className="absolute -top-2 -right-2.5 min-w-4 h-4 px-1 rounded-full bg-blue-600 text-white text-[10px] font-semibold leading-4 text-center"
              data-testid="unread"
            >
              {agent.unread > 99 ? '99+' : agent.unread}
            </span>
          )}
        </span>
      </div>
      {pct !== undefined && <ContextBar pct={pct} size={live?.contextSize} used={live?.usedTokens} />}
      {agent.attentionReason && (
        // An attention flag (memory or a context threshold needs the operator); the status is unchanged.
        <div className="-mt-1 flex items-start gap-1 text-[11px] leading-4 text-amber-400" data-testid="attention" title={agent.attentionReason}>
          <AlertTriangle className="w-3 h-3 mt-0.5 shrink-0" aria-hidden />
          <span className="flex-1 min-w-0 line-clamp-2">{agent.attentionReason}</span>
          <button
            type="button"
            className="shrink-0 p-0.5 rounded-sm hover:bg-sidebar-hover hover:text-amber-300"
            onClick={() => void onDismissAttention()}
            aria-label="Dismiss"
            title="Dismiss"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      )}
      {/* The buttons stay together; when they and the indicator don't fit on one line, the indicator wraps to its own, on the right. */}
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-2">
        <div className="flex gap-1">
          {agent.status === 'hibernated' && (
            <span className="inline-flex">
              <button type="button" className={`${primaryAction} rounded-r-none`} disabled={!!busy} onClick={run('wake', () => onWake(dir || undefined))}>
                {busy === 'wake' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Power className="w-3.5 h-3.5" />} Wake
              </button>
              <button
                type="button"
                className={`${primaryAction} rounded-l-none border-l-white/30 px-1.5`}
                onClick={() => setShowDir((s) => !s)}
                aria-label="Wake in another directory"
              >
                <ChevronDown className="w-3.5 h-3.5" />
              </button>
            </span>
          )}
          {NEEDS_RESTART.includes(agent.status) && (
            <button type="button" className={action} disabled={!!busy} onClick={run('restart', onRestart)}>
              {busy === 'restart' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RotateCcw className="w-3.5 h-3.5" />} Restart
            </button>
          )}
          {hasSession && !withSummary && (
            <button type="button" className={action} disabled={!!busy} onClick={run('hibernate', () => onHibernate(false))}>
              {busy === 'hibernate' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Moon className="w-3.5 h-3.5" />} Hibernate
            </button>
          )}
          {hasSession && withSummary && (
            <span className="relative inline-flex" data-testid="hibernate-split">
              <button
                type="button"
                className={`${action} rounded-r-none`}
                disabled={!!busy || saving}
                onClick={run('hibernate', () => onHibernate(true))}
                title="Save a checkpoint, then hibernate"
              >
                {busy === 'hibernate' || saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Moon className="w-3.5 h-3.5" />}
                {saving ? 'Saving checkpoint…' : 'Hibernate'}
              </button>
              <button
                type="button"
                className={`${action} rounded-l-none border-l-0 px-1.5`}
                disabled={!!busy}
                onClick={() => setHibernateMenu((m) => !m)}
                aria-label="More hibernate options"
                aria-expanded={hibernateMenu}
              >
                <ChevronDown className="w-3.5 h-3.5" />
              </button>
              {hibernateMenu && (
                <div className="absolute left-0 top-full z-20 mt-1 rounded-md border border-gray-700 bg-gray-800 shadow-lg">
                  <button
                    type="button"
                    className="block w-full whitespace-nowrap px-3 py-1.5 text-left text-xs text-gray-200 hover:bg-sidebar-hover"
                    onClick={() => {
                      setHibernateMenu(false)
                      void run('hibernate', () => onHibernate(false))()
                    }}
                  >
                    Hibernate without summary
                  </button>
                </div>
              )}
            </span>
          )}
          <button type="button" className={`${action} px-1.5`} onClick={onEdit} disabled={disabled} title={`Edit ${display}`}>
            <Settings className="w-3.5 h-3.5" aria-hidden />
            <span className="sr-only">Edit</span>
          </button>
        </div>
        <span className="ml-auto">
          <ActivityIndicator agent={agent} />
        </span>
      </div>
      {showDir && agent.status === 'hibernated' && (
        <input
          className="w-full px-2 py-1 rounded-sm bg-gray-900 border border-gray-600 text-xs font-mono"
          placeholder="Working directory for this session (optional)"
          value={dir}
          onChange={(e) => setDir(e.target.value)}
          aria-label="Working directory for this session"
        />
      )}
    </div>
  )
}

const fmtTokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(Math.round(n)))

/** Context window use, as the agent's CLI last reported it. */
function ContextBar({ pct, size, used }: { pct: number; size?: number; used?: number }) {
  const color = pct >= 85 ? 'bg-red-500' : pct >= 60 ? 'bg-amber-500' : 'bg-emerald-500'
  const detail = used !== undefined && size ? `${fmtTokens(used)} of ${fmtTokens(size)} tokens` : size ? `${fmtTokens(size)}-token window` : ''
  return (
    <div className="flex items-center gap-2" title={`Context used: ${Math.round(pct)}%${detail ? ` (${detail})` : ''}`} data-testid="context">
      <div className="h-1.5 flex-1 rounded-full bg-gray-700 overflow-hidden">
        <div className={`h-full rounded-full ${color}`} style={{ width: `${Math.min(100, Math.max(0, pct))}%` }} />
      </div>
      <span className="text-xs leading-none text-gray-300 tabular-nums">{Math.round(pct)}%</span>
    </div>
  )
}
