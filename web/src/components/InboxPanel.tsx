import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, Inbox, Loader2, PenSquare, Reply, Send } from 'lucide-react'
import type { AgentView, Message, MessageSummary, TeamView } from '@shared/types'
import { apiGet, apiPost, errorMessage } from '@web/api'
import { usePagedList } from '@web/hooks/usePagedList'
import { usePoll } from '@web/hooks/usePoll'
import { loadSetting, saveSetting } from '@web/lib/storage'
import { inputClass, labelClass, primaryButton, secondaryButton } from './Modal'
import EmptyState from './EmptyState'

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const NOTIFY_ASKED = 'spinflip.notificationsAsked'

/** Ask for browser-notification permission once; a refusal is respected quietly. */
function askForNotificationsOnce() {
  try {
    if (typeof Notification === 'undefined' || Notification.permission !== 'default' || loadSetting(NOTIFY_ASKED)) return
    saveSetting(NOTIFY_ASKED, '1')
    void Notification.requestPermission().catch(() => {})
  } catch {
    // unsupported
  }
}

function notify(title: string, body: string) {
  try {
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') new Notification(title, { body })
  } catch {
    // ignore
  }
}

/** Unread count for the operator's inbox (capped at one page). */
export function useUnreadCount(): { count: number; more: boolean } {
  const unread = usePoll<{ items: MessageSummary[]; nextCursor: string | null }>('/api/messages/inbox?unread=1&limit=200', 3000)
  return { count: unread.data?.items.length ?? 0, more: !!unread.data?.nextCursor }
}

interface Props {
  agents: AgentView[]
  teams: TeamView[]
  unread: { count: number; more: boolean }
}

/** The operator's (`human`) inbox: list, read, reply and compose. */
export default function InboxPanel({ agents, teams, unread }: Props) {
  const list = usePagedList<MessageSummary>('/api/messages/inbox')
  const [open, setOpen] = useState<Message | null>(null)
  const [composing, setComposing] = useState(false)
  const [error, setError] = useState('')

  // A browser notification when the unread count goes up.
  const lastUnread = useRef<number | null>(null)
  useEffect(() => {
    askForNotificationsOnce()
  }, [])
  useEffect(() => {
    if (lastUnread.current !== null && unread.count > lastUnread.current) {
      const newest = list.items.find((m) => !m.readAt)
      notify('SpinFlip: new message', newest ? `${newest.from}: ${newest.subject}` : `${unread.count} unread`)
    }
    lastUnread.current = unread.count
  }, [unread.count, list.items])

  async function openMessage(id: string) {
    setError('')
    try {
      setOpen(await apiGet<Message>(`/api/messages/${encodeURIComponent(id)}`)) // marks it read
      void list.refresh()
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  if (composing) {
    return <Compose agents={agents} teams={teams} onDone={() => setComposing(false)} />
  }
  if (open) {
    return <MessageView message={open} onBack={() => setOpen(null)} onReplied={() => void list.refresh()} />
  }
  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="flex items-center justify-between px-3 py-2 border-b border-gray-700">
        <span className="text-xs text-gray-400" data-testid="inbox-unread">
          {unread.count}
          {unread.more ? '+' : ''} unread
        </span>
        <button type="button" className={secondaryButton} onClick={() => setComposing(true)}>
          <PenSquare className="w-4 h-4" /> Compose
        </button>
      </div>
      {error && <p className="px-3 py-2 text-sm text-red-400">{error}</p>}
      {list.loaded && list.items.length === 0 ? (
        <EmptyState Icon={Inbox} title="No messages yet." testId="inbox-empty">
          Messages agents send to you will appear here.
        </EmptyState>
      ) : (
        <ul className="flex-1 overflow-y-auto custom-scrollbar divide-y divide-gray-800" data-testid="inbox-list">
          {list.items.map((m) => (
            <li key={m.id}>
              <button type="button" className="w-full text-left px-3 py-2 hover:bg-gray-800" onClick={() => void openMessage(m.id)} data-message={m.id}>
                <div className="flex items-center gap-2 text-xs">
                  {!m.readAt && <span className="w-2 h-2 rounded-full bg-blue-500" aria-label="unread" />}
                  <span className={m.readAt ? 'text-gray-400' : 'text-gray-100 font-semibold'}>{m.from}</span>
                  {m.viaTeam && <span className="text-gray-500">via team:{m.viaTeam}</span>}
                  <span className="ml-auto text-gray-500">{when(m.createdAt)}</span>
                </div>
                <div className={`text-sm truncate ${m.readAt ? 'text-gray-400' : 'text-gray-100'}`}>{m.subject}</div>
              </button>
            </li>
          ))}
          {list.hasOlder && (
            <li className="p-2 text-center">
              <button type="button" className={secondaryButton} onClick={() => void list.loadOlder()} disabled={list.loading}>
                {list.loading && <Loader2 className="w-4 h-4 animate-spin" />} Load older
              </button>
            </li>
          )}
        </ul>
      )}
    </div>
  )
}

function MessageView({ message, onBack, onReplied }: { message: Message; onBack: () => void; onReplied: () => void }) {
  const [reply, setReply] = useState('')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  async function send() {
    setBusy(true)
    setStatus('')
    try {
      await apiPost(`/api/messages/${encodeURIComponent(message.id)}/reply`, { body: reply })
      setReply('')
      setStatus('Reply sent.')
      onReplied()
    } catch (err) {
      setStatus(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="px-3 py-2 border-b border-gray-700">
        <button type="button" className="inline-flex items-center gap-1 text-sm text-gray-400 hover:text-gray-100" onClick={onBack}>
          <ArrowLeft className="w-4 h-4" /> Inbox
        </button>
      </div>
      <div className="flex-1 overflow-y-auto custom-scrollbar p-3 space-y-2">
        <h3 className="font-semibold">{message.subject}</h3>
        <div className="text-xs text-gray-400">
          From <strong className="text-gray-200">{message.from}</strong> to {message.to}
          {message.viaTeam ? ` (via team:${message.viaTeam})` : ''} · {when(message.createdAt)} · {message.priority}
        </div>
        <pre className="whitespace-pre-wrap wrap-break-word font-mono text-sm text-gray-200 bg-gray-900 rounded-sm p-2" data-testid="message-body">
          {message.body}
        </pre>
      </div>
      <form
        className="p-3 border-t border-gray-700 space-y-2"
        onSubmit={(e) => {
          e.preventDefault()
          void send()
        }}
      >
        <textarea
          className={inputClass}
          rows={3}
          value={reply}
          onChange={(e) => setReply(e.target.value)}
          placeholder={`Reply to ${message.from}…`}
          aria-label="Reply"
        />
        <div className="flex items-center justify-between">
          <span className="text-xs text-gray-400">{status}</span>
          <button type="submit" className={primaryButton} disabled={busy || !reply.trim()}>
            <Reply className="w-4 h-4" /> Reply
          </button>
        </div>
      </form>
    </div>
  )
}

function Compose({ agents, teams, onDone }: { agents: AgentView[]; teams: TeamView[]; onDone: () => void }) {
  const [to, setTo] = useState('')
  const [subject, setSubject] = useState('')
  const [body, setBody] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function send() {
    setBusy(true)
    setError('')
    try {
      await apiPost('/api/messages', { to, subject, body })
      onDone()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form
      className="flex-1 min-h-0 flex flex-col p-3 space-y-3"
      onSubmit={(e) => {
        e.preventDefault()
        void send()
      }}
    >
      <div>
        <label className={labelClass} htmlFor="compose-to">
          To
        </label>
        <select id="compose-to" className={inputClass} value={to} onChange={(e) => setTo(e.target.value)} required>
          <option value="">Choose…</option>
          {teams.length > 0 && (
            <optgroup label="Teams (every member)">
              {teams.map((t) => (
                <option key={t.id} value={`team:${t.name}`}>
                  team:{t.name}
                </option>
              ))}
            </optgroup>
          )}
          <optgroup label="Agents">
            {agents.map((a) => (
              <option key={a.id} value={a.name}>
                {a.label ? `${a.label} (${a.name})` : a.name}
              </option>
            ))}
          </optgroup>
        </select>
      </div>
      <div>
        <label className={labelClass} htmlFor="compose-subject">
          Subject
        </label>
        <input id="compose-subject" className={inputClass} value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={200} required />
      </div>
      <div className="flex-1 min-h-0 flex flex-col">
        <label className={labelClass} htmlFor="compose-body">
          Message
        </label>
        <textarea id="compose-body" className={`${inputClass} flex-1 min-h-[120px]`} value={body} onChange={(e) => setBody(e.target.value)} />
      </div>
      {error && (
        <p className="text-sm text-red-400" role="alert">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <button type="button" className={secondaryButton} onClick={onDone}>
          Cancel
        </button>
        <button type="submit" className={primaryButton} disabled={busy || !to || !subject}>
          <Send className="w-4 h-4" /> Send
        </button>
      </div>
    </form>
  )
}
