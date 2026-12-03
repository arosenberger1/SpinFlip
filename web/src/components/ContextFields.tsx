import type { ContextThreshold, EffectiveContext, ThresholdAction } from '@shared/types'
import { DEFAULT_SETTINGS, MAX_THRESHOLD_PCT, MIN_THRESHOLD_PCT } from '@shared/constants'
import { inputClass, labelClass } from './Modal'
import Toggle from './Toggle'

const ACTIONS: { id: ThresholdAction; label: string }[] = [
  { id: 'compact', label: 'Compact' },
  { id: 'restart', label: 'Restart (needs memory)' },
  { id: 'hibernate', label: 'Hibernate (needs memory)' },
]

/**
 * A context threshold's fields: on or off, the percentage and the action.
 * `canCompact` false disables Compact (a provider without a
 * compact command).
 */
export function ThresholdFields({
  value,
  onChange,
  idPrefix,
  canCompact = true,
  toggleLabel = 'On',
}: {
  value: ContextThreshold
  onChange: (v: ContextThreshold) => void
  idPrefix: string
  canCompact?: boolean
  /** The switch's label: "On" in the dialogs, "Context Threshold" in the Settings tab. */
  toggleLabel?: string
}) {
  return (
    <div className="space-y-3" data-testid={`${idPrefix}-threshold`}>
      <Toggle checked={value.enabled} onChange={(enabled) => onChange({ ...value, enabled })} label={toggleLabel} field="enabled" />
      <div className="grid grid-cols-2 gap-3 items-end">
        <div>
          <label className={labelClass} htmlFor={`${idPrefix}-pct`}>
            At % of context
          </label>
          <input
            id={`${idPrefix}-pct`}
            type="number"
            min={MIN_THRESHOLD_PCT}
            max={MAX_THRESHOLD_PCT}
            step={1}
            className={inputClass}
            value={value.thresholdPct}
            onChange={(e) => onChange({ ...value, thresholdPct: Math.round(Number(e.target.value)) })}
          />
        </div>
        <div>
          <label className={labelClass} htmlFor={`${idPrefix}-action`}>
            Action
          </label>
          <select
            id={`${idPrefix}-action`}
            className={inputClass}
            value={value.action}
            onChange={(e) => onChange({ ...value, action: e.target.value as ThresholdAction })}
          >
            {ACTIONS.map((a) => (
              <option key={a.id} value={a.id} disabled={a.id === 'compact' && !canCompact}>
                {a.label}
                {a.id === 'compact' && !canCompact ? " (this provider can't)" : ''}
              </option>
            ))}
          </select>
        </div>
      </div>
    </div>
  )
}

/** An agent's own settings; null means "use the global setting". */
export interface ContextOverrides {
  memory: boolean | null
  contextThreshold: ContextThreshold | null
}

/**
 * Memory and Context threshold sections for the team and agent dialogs: each
 * either inherits ("Use global") or has its own value.
 */
export function ContextOverrideFields({
  value,
  onChange,
  inheritLabel,
  idPrefix,
  canCompact,
  plain,
}: {
  value: ContextOverrides
  onChange: (v: ContextOverrides) => void
  inheritLabel: string
  idPrefix: string
  canCompact?: boolean
  /** Without the bordered fieldset and its legend, for a section that has its own heading. */
  plain?: boolean
}) {
  const memoryChoice = value.memory === null ? 'inherit' : value.memory ? 'on' : 'off'
  return (
    <fieldset className={plain ? 'space-y-3' : 'space-y-3 rounded-md border border-gray-700 p-3'} data-testid={`${idPrefix}-context`}>
      {!plain && <legend className="px-1 text-xs font-medium text-gray-400">Memory and context threshold</legend>}
      <div className="grid grid-cols-3 gap-2 items-center">
        <label className="text-sm text-gray-200" htmlFor={`${idPrefix}-memory`}>
          Memory
        </label>
        <select
          id={`${idPrefix}-memory`}
          className={`${inputClass} col-span-2`}
          value={memoryChoice}
          onChange={(e) => onChange({ ...value, memory: e.target.value === 'inherit' ? null : e.target.value === 'on' })}
        >
          <option value="inherit">{inheritLabel}</option>
          <option value="on">On: checkpoints and memory at wake</option>
          <option value="off">Off</option>
        </select>
        <label className="text-sm text-gray-200" htmlFor={`${idPrefix}-threshold-mode`}>
          Context threshold
        </label>
        <select
          id={`${idPrefix}-threshold-mode`}
          className={`${inputClass} col-span-2`}
          value={value.contextThreshold ? 'own' : 'inherit'}
          onChange={(e) => onChange({ ...value, contextThreshold: e.target.value === 'own' ? { ...DEFAULT_SETTINGS.contextThreshold, enabled: true } : null })}
        >
          <option value="inherit">{inheritLabel}</option>
          <option value="own">Its own</option>
        </select>
      </div>
      {value.contextThreshold && (
        <ThresholdFields
          value={value.contextThreshold}
          onChange={(t) => onChange({ ...value, contextThreshold: t })}
          idPrefix={idPrefix}
          canCompact={canCompact}
        />
      )}
    </fieldset>
  )
}

const ACTION_TEXT: Record<ThresholdAction, string> = { compact: 'compact', restart: 'restart', hibernate: 'hibernate' }

/** "Memory: on (global) · Threshold: 75%, restart (its own)", plus any fallback or inactive note. */
export function EffectiveContextSummary({ ctx, reportsContext }: { ctx: EffectiveContext; reportsContext?: boolean }) {
  const from = (source: string) => (source === 'agent' ? 'its own' : 'global')
  const t = ctx.threshold
  const threshold = t.enabled ? `${t.thresholdPct}%, ${ACTION_TEXT[t.effectiveAction ?? t.action]}` : 'off'
  return (
    <div className="text-xs text-gray-400 space-y-0.5" data-testid="effective-context">
      <p>
        In effect: memory {ctx.memory.enabled ? 'on' : 'off'} ({from(ctx.memory.source)}) · threshold {threshold} ({from(t.source)})
      </p>
      {t.note && <p className="text-amber-400">{t.note}</p>}
      {t.enabled && t.effectiveAction && reportsContext === false && (
        <p className="text-amber-400">Context threshold inactive: this CLI hasn&apos;t reported its context use.</p>
      )}
    </div>
  )
}
