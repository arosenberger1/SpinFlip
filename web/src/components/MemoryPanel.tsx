import { useEffect, useState } from 'react'
import { ArrowLeft, Brain, RefreshCw } from 'lucide-react'
import type { AgentView, CheckpointMeta } from '@shared/types'
import { apiGet, errorMessage } from '@web/api'
import EmptyState from './EmptyState'

const REASONS: Record<CheckpointMeta['reason'], string> = { manual: 'saved by the agent', hibernate: 'before hibernate', threshold: 'at the threshold' }
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })

/**
 * Memory tab: the checkpoints of the agent whose terminal is
 * open, newest first, read-only. A wrong checkpoint is corrected by the next one.
 */
export default function MemoryPanel({ agent }: { agent: AgentView }) {
  const [list, setList] = useState<CheckpointMeta[] | null>(null)
  const [open, setOpen] = useState<(CheckpointMeta & { text: string }) | null>(null)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)

  useEffect(() => {
    setOpen(null)
    setError('')
    apiGet<{ checkpoints: CheckpointMeta[] }>(`/api/agents/${agent.id}/checkpoints`)
      .then((r) => setList(r.checkpoints))
      .catch((err) => setError(errorMessage(err)))
  }, [agent.id, reload])

  const show = (id: string) => {
    apiGet<CheckpointMeta & { text: string }>(`/api/agents/${agent.id}/checkpoints/${id}`)
      .then(setOpen)
      .catch((err) => setError(errorMessage(err)))
  }

  if (open) {
    return (
      <div className="flex-1 min-h-0 flex flex-col" data-testid="memory-panel">
        <div className="flex items-center gap-2 px-3 py-2 border-b border-gray-700 text-sm">
          <button type="button" className="p-1 rounded-sm text-gray-400 hover:text-gray-100 hover:bg-gray-700" onClick={() => setOpen(null)} aria-label="Back">
            <ArrowLeft className="w-4 h-4" />
          </button>
          <span className="font-medium">{when(open.createdAt)}</span>
          <span className="text-gray-400 text-xs">
            {REASONS[open.reason]}
            {open.contextPct !== undefined ? ` · ${open.contextPct}%` : ''}
          </span>
        </div>
        <pre className="flex-1 min-h-0 overflow-auto scrollbar-thin p-3 text-xs whitespace-pre-wrap font-mono text-gray-200" data-testid="checkpoint-text">
          {open.text}
        </pre>
      </div>
    )
  }
  return (
    <div className="flex-1 min-h-0 flex flex-col" data-testid="memory-panel">
      <div className="flex items-center justify-between px-3 py-2 border-b border-gray-700 text-sm">
        <span className="font-medium truncate">Checkpoints of {agent.label || agent.name}</span>
        <button
          type="button"
          className="p-1 rounded-sm text-gray-400 hover:text-gray-100 hover:bg-gray-700"
          onClick={() => setReload((n) => n + 1)}
          aria-label="Refresh"
          title="Refresh"
        >
          <RefreshCw className="w-4 h-4" />
        </button>
      </div>
      {error && (
        <p className="p-3 text-sm text-red-400" role="alert">
          {error}
        </p>
      )}
      {list && list.length === 0 && (
        <EmptyState Icon={Brain} title="No checkpoints yet." testId="memory-empty">
          {agent.effectiveContext.memory.enabled
            ? `${agent.label || agent.name}'s checkpoints will appear here: saved by the agent, before a hibernate, or at a context threshold.`
            : `Memory is off for ${agent.label || agent.name}, so it saves no checkpoints.`}
        </EmptyState>
      )}
      {list && list.length > 0 && (
        <ul className="flex-1 min-h-0 overflow-y-auto scrollbar-thin divide-y divide-gray-700" data-testid="checkpoint-list">
          {list.map((c) => (
            <li key={c.id}>
              <button type="button" className="w-full px-3 py-2 text-left hover:bg-sidebar-hover" onClick={() => show(c.id)} data-checkpoint={c.id}>
                <div className="text-sm text-gray-100">{when(c.createdAt)}</div>
                <div className="text-xs text-gray-400">
                  {REASONS[c.reason]}
                  {c.contextPct !== undefined ? ` · context ${c.contextPct}%` : ''}
                </div>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
