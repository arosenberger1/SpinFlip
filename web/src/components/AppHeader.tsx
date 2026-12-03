import { Plus } from 'lucide-react'
import logo from '@web/assets/spinflip-logo.png'

const base = 'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm font-medium disabled:opacity-40 disabled:cursor-not-allowed'
/** Outlined (+ Agent) and filled (+ Team) header buttons. */
export const outlineButton = `${base} border border-gray-700 bg-gray-800 text-blue-400 hover:bg-sidebar-hover`
export const fillButton = `${base} bg-blue-600 text-white hover:bg-blue-500`

/**
 * The top bar over the sidebar and the terminal area (not the right panel, which
 * runs full height beside it): logo, + Agent and + Team. Same height as the
 * right panel's tab bar, so their bottom borders line up.
 */
export default function AppHeader({ onCreateAgent, onCreateTeam, disabled }: { onCreateAgent: () => void; onCreateTeam: () => void; disabled: boolean }) {
  return (
    <header className="h-14 shrink-0 px-4 border-b border-sidebar-border bg-surface flex items-center gap-3" data-testid="app-header">
      <img src={logo} alt="" className="h-8 w-auto" data-testid="logo" />
      <span className="text-xl font-semibold mr-4">SpinFlip</span>
      <button type="button" className={outlineButton} onClick={onCreateAgent} disabled={disabled} aria-label="New agent" title="New agent">
        <Plus className="w-4 h-4" /> Agent
      </button>
      <button type="button" className={fillButton} onClick={onCreateTeam} disabled={disabled} aria-label="New team" title="New team">
        <Plus className="w-4 h-4" /> Team
      </button>
    </header>
  )
}
