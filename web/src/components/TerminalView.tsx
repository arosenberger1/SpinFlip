import { useEffect, useRef, useState } from 'react'
import { useTerminal } from '@web/hooks/useTerminal'
import { useWebSocket } from '@web/hooks/useWebSocket'
import { createResizeMessage } from '@web/lib/websocket'
import { useTerminalRegistry } from '@web/contexts/TerminalContext'
import type { AgentStatus } from '@shared/types'
import { HAS_SESSION } from '@web/lib/agent-ui'

const LoadingSpinner = (
  <div className="absolute inset-0 flex items-center justify-center bg-terminal-bg">
    <div className="text-center">
      <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-terminal-fg/70 mx-auto mb-2" />
      <p className="text-sm text-terminal-fg/70">Initializing terminal...</p>
    </div>
  </div>
)

/** How long a focus request waits for a session to attach. */
const WANT_FOCUS_MS = 60_000

interface TerminalViewProps {
  /** Agent name; also its tmux session name. */
  agentName: string
  /** Connect only while visible. Hidden tabs stay mounted (visibility:hidden). */
  isVisible?: boolean
  /** The agent's current status; without a session the terminal stays idle (no retries). */
  status?: AgentStatus
  /** The tab currently shown. Only the active terminal ever takes the cursor. */
  isActive?: boolean
  /** Changes whenever the operator asks for this terminal (card click, Wake, tab click). */
  focusRequest?: number
  onConnectionStatusChange?: (isConnected: boolean) => void
}

/**
 * One agent's terminal: xterm.js bound to the agent's tmux session over the
 * `/term?agent=<name>` WebSocket. Initializes ONCE on mount and stays mounted
 * while hidden (tab architecture), so scrollback and the connection survive
 * switching between agents.
 *
 * While the agent has no session (hibernated) it does not connect or retry; the
 * last output stays on screen under a "No current session" note, and it
 * reconnects (re-sending the tmux history) as soon as the agent is woken.
 */
export default function TerminalView({
  agentName,
  isVisible = true,
  status = 'online',
  isActive = true,
  focusRequest = 0,
  onConnectionStatusChange,
}: TerminalViewProps) {
  const hasSession = HAS_SESSION.includes(status)
  const terminalRef = useRef<HTMLDivElement>(null)
  const [isReady, setIsReady] = useState(false)
  const messageBufferRef = useRef<string[]>([])
  const { registerTerminal, unregisterTerminal, reportActivity } = useTerminalRegistry()

  const { terminal, initializeTerminal, fitTerminal, setSendData } = useTerminal({
    sessionId: agentName,
    onRegister: (fitAddon) => registerTerminal(agentName, fitAddon),
    onUnregister: () => unregisterTerminal(agentName),
  })

  // The WebSocket callbacks are long-lived; read the current terminal through a ref.
  const terminalInstanceRef = useRef<typeof terminal>(null)
  // Pending post-connect refits, cancelled on close or unmount.
  const refitTimeoutsRef = useRef<ReturnType<typeof setTimeout>[]>([])
  // On RECONNECT, clear the buffer before the server re-sends history, so
  // content isn't duplicated on every reconnect. The clear waits for the first
  // output: a socket can open and then be told "no session", and that must not
  // wipe the last screen of a hibernated agent.
  const hasConnectedOnceRef = useRef(false)
  const clearOnOutputRef = useRef(false)
  // The operator asked for this terminal before it had a session to type into
  // (e.g. right after Wake): focus again when one attaches. Holds until then,
  // or WANT_FOCUS_MS, so a much later wake by another agent can't steal focus.
  const wantsFocusUntilRef = useRef(0)
  const isActiveRef = useRef(isActive)
  isActiveRef.current = isActive
  const containerRef = useRef<HTMLDivElement>(null)

  /**
   * Put the cursor in this terminal, but only if it is the visible tab and the
   * operator asked for it or isn't typing somewhere else (a reconnect must not
   * pull the cursor out of the inbox or a dialog).
   */
  const focusIfWanted = () => {
    const t = terminalInstanceRef.current
    if (!t || !isActiveRef.current) return
    const el = document.activeElement
    const idle = !el || el === document.body || !!containerRef.current?.contains(el)
    if (Date.now() > wantsFocusUntilRef.current && !idle) return
    try {
      t.focus()
    } catch {
      // Renderer not ready (e.g. WebGL context loss); it recovers on its own.
    }
  }

  useEffect(() => {
    terminalInstanceRef.current = terminal
    return () => {
      terminalInstanceRef.current = null
      refitTimeoutsRef.current.forEach(clearTimeout)
      refitTimeoutsRef.current = []
    }
  }, [terminal])

  const { isConnected, sendMessage, connect, connectionError, errorHint, connectionMessage, noSession } = useWebSocket({
    agentName,
    initialCols: terminal?.cols, // so the PTY spawns at the right size
    initialRows: terminal?.rows,
    autoConnect: isVisible && isReady && hasSession,
    onOpen: () => {
      reportActivity(agentName)
      onConnectionStatusChange?.(true)

      if (hasConnectedOnceRef.current) clearOnOutputRef.current = true
      hasConnectedOnceRef.current = true

      // Send the real size immediately, then again after layout settles: layout
      // transitions can finish after the first fit, and tmux may have been spawned
      // at a stale width. Re-sending forces SIGWINCH and a redraw at the right size.
      const refit = () => {
        const t = terminalInstanceRef.current
        if (!t) return
        try {
          fitTerminal()
          sendMessage(createResizeMessage(t.cols, t.rows))
        } catch (e) {
          console.warn('[Terminal] Refit failed:', e)
        }
      }
      refit()
      refitTimeoutsRef.current = [setTimeout(refit, 100), setTimeout(refit, 500), setTimeout(refit, 1500)]
    },
    onClose: () => {
      refitTimeoutsRef.current.forEach(clearTimeout)
      refitTimeoutsRef.current = []
      onConnectionStatusChange?.(false)
    },
    onMessage: (data) => {
      // Control messages are JSON with a `type`; everything else is terminal output.
      try {
        const parsed = JSON.parse(data)
        if (parsed.type === 'history-complete') {
          setTimeout(() => {
            const t = terminalInstanceRef.current
            if (!t) return
            fitTerminal()
            sendMessage(createResizeMessage(t.cols, t.rows))
            setTimeout(() => {
              try {
                terminalInstanceRef.current?.scrollToBottom()
              } catch {
                // Renderer not ready (e.g. WebGL context loss); it recovers on its own.
              }
              focusIfWanted()
              wantsFocusUntilRef.current = 0
            }, 50)
          }, 100)
          return
        }
        if (parsed.type) return // unknown protocol message: never print raw JSON
      } catch {
        // Not JSON: terminal output.
      }

      if (terminalInstanceRef.current) {
        if (clearOnOutputRef.current) {
          clearOnOutputRef.current = false
          terminalInstanceRef.current.reset()
        }
        terminalInstanceRef.current.write(data)
      } else {
        messageBufferRef.current.push(data)
      }
    },
  })

  // The operator asked for this terminal: take the cursor now (also on a
  // hibernated tab, so Wake's keystrokes land here), and again once attached.
  useEffect(() => {
    if (!focusRequest || !isActive) return
    wantsFocusUntilRef.current = Date.now() + WANT_FOCUS_MS
    focusIfWanted()
    if (isConnected) wantsFocusUntilRef.current = 0
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequest])
  // A brand-new tab: the request came before xterm existed.
  useEffect(() => {
    if (terminal && Date.now() <= wantsFocusUntilRef.current) focusIfWanted()
  }, [terminal])

  // The server said "no session" but the agent has one again (e.g. woken between
  // two status polls): try again whenever the status changes.
  useEffect(() => {
    if (hasSession && noSession && isVisible && isReady) connect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status])

  // Let useTerminal's paste handler always use the current WebSocket sender.
  useEffect(() => {
    setSendData(isConnected ? sendMessage : null)
    return () => setSendData(null)
  }, [isConnected, sendMessage, setSendData])

  // Initialize ONCE on mount, after the container has non-zero size.
  useEffect(() => {
    let cleanup: (() => void) | undefined
    let resizeObserver: ResizeObserver | null = null
    let mounted = true

    const doInit = async (el: HTMLDivElement) => {
      if (!mounted) return
      try {
        cleanup = await initializeTerminal(el)
        if (mounted) setIsReady(true)
      } catch (error) {
        console.error(`[Terminal] Failed to initialize terminal for ${agentName}:`, error)
      }
    }

    const el = terminalRef.current
    if (el) {
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        void doInit(el)
      } else {
        resizeObserver = new ResizeObserver((entries) => {
          for (const entry of entries) {
            if (entry.contentRect.width > 0 && entry.contentRect.height > 0) {
              resizeObserver?.disconnect()
              resizeObserver = null
              void doInit(el)
              return
            }
          }
        })
        resizeObserver.observe(el)
      }
    }

    return () => {
      mounted = false
      resizeObserver?.disconnect()
      cleanup?.()
      setIsReady(false)
      messageBufferRef.current = []
    }
    // Initialize once; the component stays mounted while hidden.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Flush output that arrived before the terminal was ready.
  useEffect(() => {
    if (terminal && messageBufferRef.current.length > 0) {
      messageBufferRef.current.forEach((msg) => terminal.write(msg))
      messageBufferRef.current = []
    }
  }, [terminal])

  // Keyboard input → PTY.
  useEffect(() => {
    if (!terminal || !isConnected) return
    const disposable = terminal.onData((data) => sendMessage(data))
    return () => disposable.dispose()
  }, [terminal, isConnected, sendMessage])

  // Terminal resize → PTY.
  useEffect(() => {
    if (!terminal || !isConnected) return
    const disposable = terminal.onResize(({ cols, rows }) => sendMessage(createResizeMessage(cols, rows)))
    return () => disposable.dispose()
  }, [terminal, isConnected, sendMessage])

  return (
    <div ref={containerRef} className="flex-1 flex flex-col bg-terminal-bg overflow-hidden" data-terminal-view={agentName}>
      {(!hasSession || noSession) && (
        <div className="px-4 py-2 bg-gray-800/80 border-b border-gray-700" data-testid="no-session">
          <p className="text-sm text-gray-300">No current session{status === 'hibernated' ? ` — ${agentName} is hibernated` : ''}. Wake it to reconnect.</p>
        </div>
      )}

      {hasSession && !noSession && connectionMessage && !connectionError && (
        <div className="px-4 py-2 bg-yellow-900/20 border-b border-yellow-800">
          <p className="text-sm text-yellow-400">{connectionMessage}</p>
        </div>
      )}

      {hasSession && !noSession && connectionError && (
        <div className="px-4 py-3 bg-red-900/20 border-b border-red-800">
          <p className="text-sm text-red-400">{connectionError.message}</p>
          {errorHint && <p className="mt-1 text-xs text-gray-300 font-mono">{errorHint}</p>}
        </div>
      )}

      {/* min-h-0 lets the flex item shrink; overflow-hidden keeps xterm inside. */}
      <div className="relative flex flex-col overflow-hidden" style={{ flex: '1 1 0%', minHeight: 0 }}>
        <div ref={terminalRef} style={{ flex: '1 1 0%', minHeight: 0, width: '100%', position: 'relative' }} />
        {!isReady && LoadingSpinner}
      </div>
    </div>
  )
}
