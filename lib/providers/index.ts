/**
 * Provider adapters: one per agent CLI.
 */
import type { ProviderId } from '@shared/types'
import { getConfig } from '@lib/config'
import type { ProviderAdapter } from './types'
import { fakeProvider } from './fake'
import { claudeProvider } from './claude'
import { codexProvider } from './codex'
import { cursorProvider } from './cursor'

export type { ProviderAdapter, ExitStep } from './types'

const REAL: ProviderAdapter[] = [claudeProvider, codexProvider, cursorProvider]

const ALL: Record<string, ProviderAdapter> = Object.fromEntries([...REAL, fakeProvider].map((p) => [p.id, p]))

/** The adapter for `id`. Throws for an unknown id, or for `fake` when it isn't enabled. */
export function getProvider(id: ProviderId | string): ProviderAdapter {
  const p = ALL[id]
  if (!p || (p.id === 'fake' && !getConfig().enableFakeProvider)) throw new Error(`Unknown provider: ${id}`)
  return p
}

/** The providers on offer: the real ones, plus `fake` when enabled. */
export function listProviders(): ProviderAdapter[] {
  return getConfig().enableFakeProvider ? [...REAL, fakeProvider] : [...REAL]
}

/**
 * Does the pane's last 40 lines show an open permission, question or trust prompt?
 * Trailing blank lines are trimmed first, so a pattern may anchor to the end with
 * `$` (no `m` flag needed) to mean "still open at the bottom of the pane".
 */
export function paneHasBlockingPrompt(adapter: ProviderAdapter, paneText: string): boolean {
  const tail = paneText.replace(/\s+$/, '').split('\n').slice(-40).join('\n')
  return adapter.blockingPromptPatterns.some((re) => re.test(tail))
}
