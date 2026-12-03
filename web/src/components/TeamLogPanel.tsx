import { useEffect, useRef, useState } from 'react'
import { Loader2, MessagesSquare } from 'lucide-react'
import type { Message, MessageSummary, TeamView } from '@shared/types'
import { apiGet, errorMessage } from '@web/api'
import { usePagedList } from '@web/hooks/usePagedList'
import { secondaryButton } from './Modal'
import EmptyState from './EmptyState'

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

/** The selected team's message stream, newest at the bottom. Bodies load on click. */
export default function TeamLogPanel({ team }: { team: TeamView }) {
  const list = usePagedList<MessageSummary>(`/api/teams/${team.id}/messages`)
  const [bodies, setBodies] = useState<Record<string, string>>({})
  const bottom = useRef<HTMLDivElement>(null)
  const newestId = list.items[0]?.id

  // Follow new messages at the bottom.
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' })
  }, [newestId])

  async function toggle(id: string) {
    if (bodies[id] !== undefined) {
      setBodies(({ [id]: _, ...rest }) => rest)
      return
    }
    try {
      const m = await apiGet<Message>(`/api/messages/${encodeURIComponent(id)}`)
      setBodies((b) => ({ ...b, [id]: m.body }))
    } catch (err) {
      setBodies((b) => ({ ...b, [id]: `(${errorMessage(err)})` }))
    }
  }

  const oldestFirst = [...list.items].reverse()
  if (list.loaded && list.items.length === 0) {
    return (
      <EmptyState Icon={MessagesSquare} title="No team activity yet." testId="team-log">
        Messages sent to or within team {team.name} will appear here.
      </EmptyState>
    )
  }
  return (
    <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar" data-testid="team-log">
      {list.hasOlder && (
        <div className="p-2 text-center">
          <button type="button" className={secondaryButton} onClick={() => void list.loadOlder()} disabled={list.loading}>
            {list.loading && <Loader2 className="w-4 h-4 animate-spin" />} Load older
          </button>
        </div>
      )}
      <ul className="divide-y divide-gray-800">
        {oldestFirst.map((m) => (
          <li key={m.id} className="px-3 py-2 cursor-pointer hover:bg-gray-800/60" onClick={() => void toggle(m.id)} data-log-message={m.id}>
            <div className="flex items-center gap-1 text-xs text-gray-400">
              <strong className="text-gray-200">{m.from}</strong> → {m.viaTeam ? `team:${m.viaTeam} (${m.to})` : m.to}
              <span className="ml-auto">{when(m.createdAt)}</span>
            </div>
            <div className="text-sm text-gray-200 truncate">{m.subject}</div>
            {bodies[m.id] !== undefined && (
              <pre className="mt-1 whitespace-pre-wrap wrap-break-word font-mono text-xs text-gray-300 bg-gray-900 rounded-sm p-2">{bodies[m.id]}</pre>
            )}
          </li>
        ))}
      </ul>
      <div ref={bottom} />
    </div>
  )
}
