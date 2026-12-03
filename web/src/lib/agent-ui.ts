import type { AgentStatus } from '@shared/types'

const PALETTE = ['bg-blue-600', 'bg-emerald-600', 'bg-violet-600', 'bg-amber-600', 'bg-rose-600', 'bg-cyan-600', 'bg-fuchsia-600', 'bg-lime-600']

/** A stable colour for a name (hash-based, no hard-coded names). */
export function colorFor(name: string): string {
  let h = 0
  for (const c of name) h = (c.charCodeAt(0) + ((h << 5) - h)) | 0
  return PALETTE[Math.abs(h) % PALETTE.length]
}

export function initials(text: string): string {
  const parts = text.split(/[\s-_]+/).filter(Boolean)
  return ((parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? '')).toUpperCase()
}

/** The status pill's colours: border, tint and text (the dot takes the text colour). */
export const STATUS_STYLE: Record<AgentStatus, string> = {
  online: 'border-emerald-500/60 bg-emerald-500/10 text-emerald-400',
  waking: 'border-blue-500/60 bg-blue-500/10 text-blue-400',
  'needs-attention': 'border-amber-500/60 bg-amber-500/10 text-amber-400',
  exited: 'border-red-500/60 bg-red-500/10 text-red-400',
  orphaned: 'border-red-500/60 bg-red-500/10 text-red-400',
  hibernated: 'border-gray-600 bg-gray-700/40 text-gray-400',
}

export const STATUS_LABEL: Record<AgentStatus, string> = {
  online: 'Online',
  waking: 'Waking',
  'needs-attention': 'Needs attention',
  exited: 'Exited',
  orphaned: 'Orphaned',
  hibernated: 'Hibernated',
}

export { HAS_SESSION } from '@shared/constants'
/** Statuses that need a restart to get a working, tokened session again. */
export const NEEDS_RESTART: AgentStatus[] = ['orphaned', 'needs-attention', 'exited']
