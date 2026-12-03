/**
 * Live status reported by agents' CLIs through their status line (model and
 * context use). Kept in memory only: it describes the current
 * session, so it is cleared at wake and hibernate and never persisted.
 */
import type { LiveStatus, StatusReport } from '@shared/types'

const live = new Map<string, LiveStatus>()

function finite(v: unknown, min: number, max: number): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : undefined
}

/** Printable text only, at most 100 characters. */
function text(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined
  const t = v
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .trim()
    .slice(0, 100)
  return t || undefined
}

/** Keep only known fields, each clamped to a sane range; unknown fields are dropped. */
export function sanitizeReport(body: unknown): StatusReport {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const r: StatusReport = {
    model: text(b.model),
    contextPct: finite(b.contextPct, 0, 100),
    contextSize: finite(b.contextSize, 0, 100_000_000),
    usedTokens: finite(b.usedTokens, 0, 100_000_000),
    costUsd: finite(b.costUsd, 0, 1_000_000),
  }
  return Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined)) as StatusReport
}

export function setLiveStatus(agentId: string, report: StatusReport): LiveStatus {
  const s: LiveStatus = { ...report, updatedAt: new Date().toISOString() }
  live.set(agentId, s)
  return s
}

export function getLiveStatus(agentId: string): LiveStatus | null {
  return live.get(agentId) ?? null
}

export function clearLiveStatus(agentId: string): void {
  live.delete(agentId)
}

export function clearAllLiveStatusForTests(): void {
  live.clear()
}
