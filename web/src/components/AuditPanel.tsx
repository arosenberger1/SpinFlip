import { History, Loader2 } from 'lucide-react'
import type { TeamView } from '@shared/types'
import { usePagedList } from '@web/hooks/usePagedList'
import { secondaryButton } from './Modal'
import EmptyState from './EmptyState'

interface AuditRow {
  id: number
  ts: string
  actor: string
  action: string
  target: string | null
}

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })

/** The selected team's audit rows, newest first. */
export default function AuditPanel({ team }: { team: TeamView }) {
  const list = usePagedList<AuditRow>(`/api/teams/${team.id}/audit`)
  if (list.loaded && list.items.length === 0) {
    return (
      <EmptyState Icon={History} title="No audit events yet.">
        Messages, wakes, hibernations, restarts and scheduled runs in team {team.name} will be recorded here.
      </EmptyState>
    )
  }
  return (
    <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar">
      <table className="w-full text-xs" data-testid="audit-table">
        <thead className="sticky top-0 bg-gray-900 text-gray-400">
          <tr>
            <th className="text-left font-medium px-3 py-1.5">Time</th>
            <th className="text-left font-medium px-2 py-1.5">Actor</th>
            <th className="text-left font-medium px-2 py-1.5">Action</th>
            <th className="text-left font-medium px-2 py-1.5">Target</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-800">
          {list.items.map((r) => (
            <tr key={r.id}>
              <td className="px-3 py-1 text-gray-400 whitespace-nowrap">{when(r.ts)}</td>
              <td className="px-2 py-1">{r.actor}</td>
              <td className="px-2 py-1">{r.action}</td>
              <td className="px-2 py-1 text-gray-300">{r.target ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {list.hasOlder && (
        <div className="p-2 text-center">
          <button type="button" className={secondaryButton} onClick={() => void list.loadOlder()} disabled={list.loading}>
            {list.loading && <Loader2 className="w-4 h-4 animate-spin" />} Load older
          </button>
        </div>
      )}
    </div>
  )
}
