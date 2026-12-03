/**
 * Global settings: $SPINFLIP_HOME/settings.json (memory and the context
 * threshold). Same crash-safe JSON store as the definition files.
 * Every field may be left out; missing fields take the defaults, so a missing
 * file (as after an upgrade) means memory on and the threshold off.
 */
import type { ContextThreshold, DefinitionsHealth, Settings, SettingsFile, SettingsPatch } from '@shared/types'
import { CHECKPOINTS_KEPT_RANGE, CHECKPOINT_TIMEOUT_RANGE, DEFAULT_SETTINGS, MAX_THRESHOLD_PCT, MIN_THRESHOLD_PCT, THRESHOLD_ACTIONS } from '@shared/constants'
import { getConfig } from '@lib/config'
import { invalidField, ok, type ServiceResult } from '@lib/service-errors'
import type { ValidationResult } from '@lib/json-store'
import { storeErrorResult, storeFor } from '@lib/definitions'

const KEY_ORDER = ['version', 'memory', 'contextThreshold', 'enabled', 'thresholdPct', 'action', 'checkpointTimeoutMin', 'checkpointsKept']

/** Why `v` isn't a valid threshold, or null. Shared by settings, agents and teams. */
export function thresholdProblem(v: unknown): string | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'must be an object with enabled, thresholdPct and action'
  const t = v as Partial<ContextThreshold>
  const extra = Object.keys(t).filter((k) => !['enabled', 'thresholdPct', 'action'].includes(k))
  if (extra.length) return `unknown field ${extra[0]}`
  if (typeof t.enabled !== 'boolean') return 'enabled must be true or false'
  if (typeof t.thresholdPct !== 'number' || !Number.isInteger(t.thresholdPct) || t.thresholdPct < MIN_THRESHOLD_PCT || t.thresholdPct > MAX_THRESHOLD_PCT) {
    return `thresholdPct must be a whole number from ${MIN_THRESHOLD_PCT} to ${MAX_THRESHOLD_PCT}`
  }
  if (!(THRESHOLD_ACTIONS as readonly string[]).includes(t.action as string)) return `action must be one of ${THRESHOLD_ACTIONS.join(', ')}`
  return null
}

function rangeProblem(v: unknown, [min, max]: readonly [number, number]): string | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? null : `must be a whole number from ${min} to ${max}`
}

/** Problems in a settings object; `partial` allows any subset of the fields. */
function settingsProblems(v: Record<string, unknown>): string[] {
  const errors: string[] = []
  const extra = Object.keys(v).filter((k) => !['version', 'memory', 'contextThreshold', 'checkpointTimeoutMin', 'checkpointsKept'].includes(k))
  for (const k of extra) errors.push(`${k}: unknown setting`)
  if (v.memory !== undefined && typeof v.memory !== 'boolean') errors.push('memory: must be true or false')
  if (v.contextThreshold !== undefined) {
    const p = thresholdProblem(v.contextThreshold)
    if (p) errors.push(`contextThreshold: ${p}`)
  }
  if (v.checkpointTimeoutMin !== undefined) {
    const p = rangeProblem(v.checkpointTimeoutMin, CHECKPOINT_TIMEOUT_RANGE)
    if (p) errors.push(`checkpointTimeoutMin: ${p}`)
  }
  if (v.checkpointsKept !== undefined) {
    const p = rangeProblem(v.checkpointsKept, CHECKPOINTS_KEPT_RANGE)
    if (p) errors.push(`checkpointsKept: ${p}`)
  }
  return errors
}

export function validateSettingsFile(raw: unknown): ValidationResult<SettingsFile> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: ['must be an object'], warnings: [] }
  const v = raw as Record<string, unknown>
  const errors = settingsProblems(v)
  if (v.version !== 1) errors.unshift('version must be 1')
  return errors.length ? { ok: false, errors, warnings: [] } : { ok: true, value: v as unknown as SettingsFile, errors, warnings: [] }
}

function store() {
  return storeFor<SettingsFile>({
    file: getConfig().settingsFile,
    empty: () => ({ version: 1 }),
    validate: validateSettingsFile,
    keyOrder: KEY_ORDER,
    backupsDir: getConfig().backupsDir,
  })
}

export function settingsHealth(): DefinitionsHealth {
  const { ok: healthy, errors, warnings } = store().health()
  return { ok: healthy, errors, warnings }
}

/** The global settings, defaults filled in. */
export function getSettings(): Settings {
  const f = store().get()
  return {
    memory: f.memory ?? DEFAULT_SETTINGS.memory,
    contextThreshold: f.contextThreshold ?? { ...DEFAULT_SETTINGS.contextThreshold },
    checkpointTimeoutMin: f.checkpointTimeoutMin ?? DEFAULT_SETTINGS.checkpointTimeoutMin,
    checkpointsKept: f.checkpointsKept ?? DEFAULT_SETTINGS.checkpointsKept,
  }
}

export async function updateSettings(patch: SettingsPatch): Promise<ServiceResult<Settings>> {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return invalidField('body', 'expected an object')
  if ('version' in patch) return invalidField('version', "version can't be changed")
  const problems = settingsProblems(patch as Record<string, unknown>)
  if (problems.length) {
    const [field, ...rest] = problems[0].split(': ')
    return invalidField(field, rest.join(': ') || problems[0])
  }
  try {
    await store().update((draft) => {
      Object.assign(draft, patch)
    })
    return ok(getSettings())
  } catch (err) {
    return storeErrorResult(err)
  }
}
