/**
 * Crash-safe, hand-editable JSON file store for agent and team definitions.
 * Used by lib/agents.ts and lib/teams.ts.
 *
 * - Reads are served from memory. `checkForChanges()` notices a hand edit
 *   (modification time, size or inode changed) and reloads.
 * - Every load is validated. An invalid file keeps the LAST VALID value in
 *   memory, marks the store unhealthy and blocks writes, so a broken hand edit
 *   is never overwritten.
 * - Writes are serialized, back up the previous file (newest 20 kept), and go
 *   temp file → fsync → rename → fsync(dir): a crash leaves the old file or the
 *   new one, never a truncated one.
 * - Output is pretty JSON with a fixed key order, so diffs stay readable.
 */
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'

export interface ValidationResult<T> {
  ok: boolean
  /** The validated value (required when ok). */
  value?: T
  errors: string[]
  warnings: string[]
}

export interface StoreHealth {
  ok: boolean
  file: string
  errors: string[]
  warnings: string[]
}

/** Thrown by update() while the file on disk is invalid. */
export class DefinitionsInvalidError extends Error {
  readonly code = 'definitions_invalid'
  constructor(
    public readonly file: string,
    public readonly errors: string[],
  ) {
    super(`${path.basename(file)} is invalid; fix it before making changes: ${errors.join('; ')}`)
  }
}

/** Thrown by update() when the mutated value fails validation. Nothing is written. */
export class ValidationFailedError extends Error {
  readonly code = 'validation_failed'
  constructor(public readonly errors: string[]) {
    super(errors.join('; '))
  }
}

export interface JsonStoreOptions<T> {
  file: string
  /** Value for a missing file (which is then created). */
  empty: () => T
  validate: (raw: unknown) => ValidationResult<T>
  /** Keys written first, in this order, at every object level; others follow alphabetically. */
  keyOrder?: string[]
  /** Where backups go (default: <dir of file>/backups). */
  backupsDir?: string
  maxBackups?: number
}

export interface JsonStore<T> {
  readonly file: string
  /** The current value (a deep copy; mutating it changes nothing). */
  get(): T
  health(): StoreHealth
  /** Reload if the file changed on disk. Returns true if it reloaded. */
  checkForChanges(): boolean
  /**
   * Apply `mutate` to a copy of the latest value, validate, back up, and write.
   * Throw from `mutate` to abort; the error propagates and nothing is written.
   */
  update(mutate: (draft: T) => T | void): Promise<T>
}

interface FileStamp {
  mtimeMs: number
  size: number
  ino: number
}

const clone = <T>(v: T): T => structuredClone(v)

function orderKeys(value: unknown, order: string[]): unknown {
  if (Array.isArray(value)) return value.map((v) => orderKeys(v, order))
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const rank = (k: string) => {
      const i = order.indexOf(k)
      return i === -1 ? order.length : i
    }
    const keys = Object.keys(obj).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    const out: Record<string, unknown> = {}
    for (const k of keys) out[k] = orderKeys(obj[k], order)
    return out
  }
  return value
}

function stampOf(file: string): FileStamp | null {
  try {
    const st = fs.statSync(file)
    return { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino }
  } catch {
    return null
  }
}

function sameStamp(a: FileStamp | null, b: FileStamp | null): boolean {
  return !!a && !!b && a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino
}

function fsyncDir(dir: string): void {
  let fd: number | null = null
  try {
    fd = fs.openSync(dir, 'r')
    fs.fsyncSync(fd)
  } catch {
    // Not supported on every platform; the rename itself is still atomic.
  } finally {
    if (fd !== null) fs.closeSync(fd)
  }
}

let backupSeq = 0

/**
 * Write `contents` to `file` crash-safely: temp file, fsync, rename, fsync of
 * the directory. A crash leaves the old file (or none) or the new one, and no
 * temp file behind on a failed rename. Also used for memory files.
 */
export function writeFileAtomic(file: string, contents: string): void {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`)
  const fd = fs.openSync(tmp, 'w', 0o600)
  try {
    fs.writeSync(fd, contents)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  try {
    fs.renameSync(tmp, file)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
  fsyncDir(dir)
}

export function createJsonStore<T>(opts: JsonStoreOptions<T>): JsonStore<T> {
  const file = path.resolve(opts.file)
  const dir = path.dirname(file)
  const backupsDir = opts.backupsDir ?? path.join(dir, 'backups')
  const maxBackups = opts.maxBackups ?? 20
  const stem = path.basename(file, '.json')

  let value: T = opts.empty()
  let stamp: FileStamp | null = null
  let healthState: StoreHealth = { ok: true, file, errors: [], warnings: [] }
  let lock: Promise<unknown> = Promise.resolve()

  function serialize(v: T): string {
    return JSON.stringify(opts.keyOrder ? orderKeys(v, opts.keyOrder) : v, null, 2) + '\n'
  }

  function backupCurrent(): void {
    if (!fs.existsSync(file)) return
    fs.mkdirSync(backupsDir, { recursive: true, mode: 0o700 })
    const ts = new Date().toISOString().replace(/:/g, '-')
    const name = `${stem}.${ts}-${String(backupSeq++ % 10000).padStart(4, '0')}.json`
    fs.copyFileSync(file, path.join(backupsDir, name))
    // Names sort chronologically: ISO timestamp, then a sequence number.
    const ours = fs
      .readdirSync(backupsDir)
      .filter((f) => f.startsWith(`${stem}.`) && f.endsWith('.json'))
      .sort()
      .reverse()
    for (const old of ours.slice(maxBackups)) fs.rmSync(path.join(backupsDir, old), { force: true })
  }

  function writeAtomic(contents: string): void {
    writeFileAtomic(file, contents)
  }

  function load(): void {
    const current = stampOf(file)
    if (!current) {
      // Missing file: create it from `empty`.
      const v = opts.empty()
      writeAtomic(serialize(v))
      value = v
      stamp = stampOf(file)
      healthState = { ok: true, file, errors: [], warnings: [] }
      return
    }
    let raw: unknown
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch (err) {
      stamp = current
      healthState = { ok: false, file, errors: [`not valid JSON: ${(err as Error).message}`], warnings: [] }
      return
    }
    const result = opts.validate(raw)
    stamp = current
    if (result.ok && result.value !== undefined) {
      value = result.value
      healthState = { ok: true, file, errors: [], warnings: result.warnings }
    } else {
      // Keep the last valid value; block writes until the file is fixed.
      healthState = { ok: false, file, errors: result.errors.length ? result.errors : ['invalid'], warnings: result.warnings }
    }
  }

  load()

  function checkForChanges(): boolean {
    if (sameStamp(stampOf(file), stamp)) return false
    load()
    return true
  }

  return {
    file,

    get() {
      return clone(value)
    },

    health() {
      return clone(healthState)
    },

    checkForChanges,

    update(mutate) {
      const run = async (): Promise<T> => {
        checkForChanges()
        if (!healthState.ok) throw new DefinitionsInvalidError(file, healthState.errors)
        const draft = clone(value)
        const next = (mutate(draft) ?? draft) as T
        const result = opts.validate(clone(next))
        if (!result.ok || result.value === undefined) throw new ValidationFailedError(result.errors)
        backupCurrent()
        writeAtomic(serialize(result.value))
        value = result.value
        stamp = stampOf(file)
        healthState = { ok: true, file, errors: [], warnings: result.warnings }
        return clone(value)
      }
      const p = lock.then(run, run)
      lock = p.catch(() => undefined)
      return p
    },
  }
}
