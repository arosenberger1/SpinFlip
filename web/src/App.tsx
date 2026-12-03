import { useEffect, useState } from 'react'
import { AlertTriangle, Loader2 } from 'lucide-react'
import type { DefinitionsHealth, WhoAmI } from '@shared/types'
import { apiGet, UnauthorizedError } from '@web/api'
import { usePoll } from '@web/hooks/usePoll'
import { TerminalProvider } from '@web/contexts/TerminalContext'
import { ToastProvider } from '@web/contexts/ToastContext'
import Workspace from '@web/components/Workspace'

type Session = { state: 'loading' } | { state: 'signed-out' } | { state: 'error'; message: string } | { state: 'ok'; me: WhoAmI }

interface Health {
  agents: DefinitionsHealth
  teams: DefinitionsHealth
}

function SignIn() {
  return (
    <div className="h-full flex items-center justify-center">
      <div className="max-w-md p-6 rounded-lg border border-gray-700 bg-gray-800">
        <h1 className="text-lg font-semibold mb-2">SpinFlip</h1>
        <p className="text-gray-300">
          Not signed in. Open the login URL printed in the server console, or run{' '}
          <code className="px-1 rounded-sm bg-gray-900 text-gray-100">yarn login-url</code>.
        </p>
      </div>
    </div>
  )
}

/** Red banner while agents.json or teams.json is invalid. */
function HealthBanner({ health }: { health: Health }) {
  const bad = (['agents', 'teams'] as const).filter((k) => !health[k].ok)
  if (!bad.length) return null
  return (
    <div className="px-4 py-2 bg-red-900/80 border-b border-red-700 text-sm" role="alert">
      {bad.map((k) => (
        <div key={k} className="flex gap-2">
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
          <span>
            <strong>{k}.json is invalid</strong>; editing is disabled until it's fixed: {health[k].errors.join('; ')}
          </span>
        </div>
      ))}
    </div>
  )
}

export default function App() {
  const [session, setSession] = useState<Session>({ state: 'loading' })

  useEffect(() => {
    apiGet<WhoAmI>('/api/whoami')
      .then((me) => setSession({ state: 'ok', me }))
      .catch((err) => setSession(err instanceof UnauthorizedError ? { state: 'signed-out' } : { state: 'error', message: String(err) }))
  }, [])

  const health = usePoll<Health>(session.state === 'ok' ? '/api/definitions/health' : null, 5000)
  // A later 401 (e.g. the cookie was cleared) drops back to the sign-in message.
  useEffect(() => {
    if (health.error instanceof UnauthorizedError) setSession({ state: 'signed-out' })
  }, [health.error])

  if (session.state === 'loading') {
    return (
      <div className="h-full flex items-center justify-center text-gray-400">
        <Loader2 className="w-5 h-5 animate-spin" />
      </div>
    )
  }
  if (session.state === 'signed-out') return <SignIn />
  if (session.state === 'error') return <p className="p-4 text-red-400">Could not reach the server: {session.message}</p>

  const editingDisabled = !!health.data && (!health.data.agents.ok || !health.data.teams.ok)
  return (
    <ToastProvider>
      <TerminalProvider>
        <div className="h-full flex flex-col">
          {health.data && <HealthBanner health={health.data} />}
          <Workspace editingDisabled={editingDisabled} />
        </div>
      </TerminalProvider>
    </ToastProvider>
  )
}
