import { SquareTerminal, X } from 'lucide-react'
import type { AgentStatus } from '@shared/types'
import EmptyState from './EmptyState'
import TerminalArt from './TerminalArt'
import ErrorBoundary from './ErrorBoundary'
import TerminalView from './TerminalView'

interface Props {
  /** Agent names with an open tab, in tab order. */
  tabs: string[]
  active: string | null
  /** Changes whenever the operator asks for the active terminal; it then takes the cursor. */
  focusRequest: number
  onSelect: (name: string) => void
  onClose: (name: string) => void
  /** Current status of the agent behind a tab (undefined if it was deleted). */
  statusOf: (name: string) => AgentStatus | undefined
}

/**
 * Terminal tabs. Every open tab stays MOUNTED and connected; inactive
 * ones are hidden with visibility:hidden + pointer-events:none, never
 * display:none (xterm would measure zero size). Switching tabs keeps scrollback
 * and the connection.
 */
export default function TerminalTabs({ tabs, active, focusRequest, onSelect, onClose, statusOf }: Props) {
  if (!tabs.length) {
    return (
      <EmptyState art={<TerminalArt />} title="Open an agent's terminal" testId="terminal-empty">
        Wake an agent from the sidebar to open its terminal.
      </EmptyState>
    )
  }
  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="flex items-end gap-0.5 px-2 pt-1 border-b border-gray-700 bg-gray-900" role="tablist">
        {tabs.map((name) => (
          <div
            key={name}
            role="tab"
            aria-selected={name === active}
            data-tab={name}
            onClick={() => onSelect(name)}
            className={`group flex items-center gap-2 px-3 py-1.5 rounded-t text-sm cursor-pointer ${
              // The active tab joins the terminal below it, which is dark in both themes.
              name === active ? 'bg-terminal-bg text-terminal-fg' : 'text-gray-400 hover:text-gray-200 hover:bg-gray-800'
            }`}
          >
            <SquareTerminal className="w-3.5 h-3.5" />
            {name}
            <button
              type="button"
              className={`text-gray-500 ${name === active ? 'hover:text-white' : 'hover:text-gray-100'}`}
              aria-label={`Close ${name} terminal`}
              onClick={(e) => {
                e.stopPropagation()
                onClose(name)
              }}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        ))}
      </div>
      <div className="relative flex-1 min-h-0 bg-terminal-bg">
        {tabs.map((name) => {
          const isActive = name === active
          return (
            <div
              key={name}
              className="absolute inset-0 flex flex-col"
              data-terminal-panel={name}
              style={{ visibility: isActive ? 'visible' : 'hidden', pointerEvents: isActive ? 'auto' : 'none', zIndex: isActive ? 10 : 0 }}
            >
              <ErrorBoundary>
                <TerminalView agentName={name} isVisible isActive={isActive} focusRequest={focusRequest} status={statusOf(name) ?? 'hibernated'} />
              </ErrorBoundary>
            </div>
          )
        })}
      </div>
    </div>
  )
}
