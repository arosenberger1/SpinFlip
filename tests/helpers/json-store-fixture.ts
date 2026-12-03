import type { JsonStoreOptions, ValidationResult } from '@lib/json-store'

export interface Counter {
  version: 1
  n: number
  items: string[]
}

export function validateCounter(raw: unknown): ValidationResult<Counter> {
  const errors: string[] = []
  const v = raw as Partial<Counter> | null
  if (!v || typeof v !== 'object') errors.push('not an object')
  else {
    if (v.version !== 1) errors.push('version must be 1')
    if (typeof v.n !== 'number' || v.n < 0) errors.push('n must be a non-negative number')
    if (!Array.isArray(v.items) || !v.items.every((i) => typeof i === 'string')) errors.push('items must be strings')
  }
  return errors.length ? { ok: false, errors, warnings: [] } : { ok: true, value: v as Counter, errors, warnings: [] }
}

export function counterStoreOptions(file: string): JsonStoreOptions<Counter> {
  return {
    file,
    empty: () => ({ version: 1, n: 0, items: [] }),
    validate: validateCounter,
    keyOrder: ['version', 'n', 'items'],
  }
}
