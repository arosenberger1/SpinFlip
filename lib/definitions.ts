/**
 * Shared plumbing for the definitions files (agents.json, teams.json):
 * one store per file path (tests switch SPINFLIP_HOME between files), and the
 * mapping from store errors to ServiceResults.
 */
import { createJsonStore, DefinitionsInvalidError, ValidationFailedError, type JsonStore, type JsonStoreOptions } from '@lib/json-store'
import { serviceError, type ServiceResult } from '@lib/service-errors'

const stores = new Map<string, JsonStore<unknown>>()

/** The store for `opts.file`, created on first use. Picks up hand edits on every call. */
export function storeFor<T>(opts: JsonStoreOptions<T>): JsonStore<T> {
  let store = stores.get(opts.file) as JsonStore<T> | undefined
  if (!store) {
    store = createJsonStore(opts)
    stores.set(opts.file, store as JsonStore<unknown>)
  } else {
    store.checkForChanges()
  }
  return store
}

/** Forget every cached store. Tests only. */
export function resetDefinitionStoresForTests(): void {
  stores.clear()
}

/** Turn a store error into a ServiceResult; rethrow anything else. */
export function storeErrorResult(err: unknown): ServiceResult<never> {
  if (err instanceof DefinitionsInvalidError) {
    return serviceError('definitions_invalid', err.message, 409, { details: { file: err.file, errors: err.errors } })
  }
  if (err instanceof ValidationFailedError) {
    return serviceError('validation_failed', err.message, 400, { details: { errors: err.errors } })
  }
  throw err
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(s: unknown): s is string {
  return typeof s === 'string' && UUID_RE.test(s)
}

export function optionalString(v: unknown): boolean {
  return v === undefined || typeof v === 'string'
}
