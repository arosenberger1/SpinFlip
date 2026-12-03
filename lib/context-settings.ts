/**
 * Which memory and threshold settings apply to an agent:
 * each feature is resolved on its own, the agent's own setting winning as a
 * whole over the global one. Restart and
 * hibernate need memory; without it they fall back to compact. Nothing here
 * refuses a combination; it only reports what will happen.
 */
import type { Agent, EffectiveContext, ProviderId, SettingSource } from '@shared/types'
import { getSettings } from '@lib/settings'
import { getProvider } from '@lib/providers'
/** Whether the provider has a compact command. */
export function providerCanCompact(provider: ProviderId): boolean {
  try {
    return !!getProvider(provider).compactCommand
  } catch {
    return false
  }
}

export function effectiveContext(agent: Agent): EffectiveContext {
  const global = getSettings()

  const memorySource: SettingSource = agent.memory !== undefined ? 'agent' : 'global'
  const memory = agent.memory ?? global.memory

  const thresholdSource: SettingSource = agent.contextThreshold ? 'agent' : 'global'
  const threshold = agent.contextThreshold ?? global.contextThreshold

  let effectiveAction: EffectiveContext['threshold']['effectiveAction'] = threshold.enabled ? threshold.action : null
  let note: string | undefined
  if (effectiveAction && effectiveAction !== 'compact' && !memory) {
    note = `${effectiveAction === 'restart' ? 'Restart' : 'Hibernate'} needs memory; compacting instead`
    effectiveAction = 'compact'
  }
  if (effectiveAction === 'compact' && !providerCanCompact(agent.provider)) {
    note = `${note ? note + '. ' : ''}This provider can't compact, so the threshold is inactive`
    effectiveAction = null
  }
  return {
    memory: { enabled: memory, source: memorySource },
    threshold: { ...threshold, source: thresholdSource, effectiveAction, ...(note ? { note } : {}) },
  }
}
