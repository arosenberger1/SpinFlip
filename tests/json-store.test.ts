import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'
import { createJsonStore, DefinitionsInvalidError, ValidationFailedError } from '@lib/json-store'
import { counterStoreOptions, validateCounter } from './helpers/json-store-fixture'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let dir: string
let file: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-jsonstore-'))
  file = path.join(dir, 'counter.json')
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

/** Bump the file's mtime so a same-size edit is still noticed. */
function handEdit(contents: string): void {
  fs.writeFileSync(file, contents)
  const t = new Date(Date.now() + 2000)
  fs.utimesSync(file, t, t)
}

describe('json-store', () => {
  it('creates a missing file from empty()', () => {
    const store = createJsonStore(counterStoreOptions(file))
    expect(store.get()).toEqual({ version: 1, n: 0, items: [] })
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ version: 1, n: 0, items: [] })
    expect(store.health().ok).toBe(true)
  })

  it('writes pretty JSON with a fixed key order and a trailing newline', async () => {
    const store = createJsonStore(counterStoreOptions(file))
    await store.update((_d) => ({ items: ['a'], n: 3, version: 1 }) as typeof _d)
    expect(fs.readFileSync(file, 'utf8')).toBe('{\n  "version": 1,\n  "n": 3,\n  "items": [\n    "a"\n  ]\n}\n')
  })

  it('backs up the previous file on each write and keeps only the newest 20', async () => {
    const store = createJsonStore(counterStoreOptions(file))
    for (let i = 1; i <= 25; i++) await store.update((d) => ({ ...d, n: i }))
    const backups = fs.readdirSync(path.join(dir, 'backups'))
    expect(backups).toHaveLength(20)
    const ns = backups.map((b) => JSON.parse(fs.readFileSync(path.join(dir, 'backups', b), 'utf8')).n).sort((a, b) => a - b)
    // 25 writes back up n = 0..24 (the value before each write); the newest 20 are n = 5..24.
    expect(ns).toEqual(Array.from({ length: 20 }, (_, i) => i + 5))
  })

  it('get() returns a copy', () => {
    const store = createJsonStore(counterStoreOptions(file))
    store.get().items.push('mutated')
    expect(store.get().items).toEqual([])
  })

  it('picks up a valid hand edit', () => {
    const store = createJsonStore(counterStoreOptions(file))
    handEdit(JSON.stringify({ version: 1, n: 42, items: ['x'] }))
    expect(store.checkForChanges()).toBe(true)
    expect(store.get().n).toBe(42)
    expect(store.checkForChanges()).toBe(false)
  })

  it('keeps the last valid value, refuses writes and leaves a broken hand edit untouched', async () => {
    const store = createJsonStore(counterStoreOptions(file))
    await store.update((d) => ({ ...d, n: 7 }))
    const broken = '{ "version": 1, "n": -1, "items": [] }'
    handEdit(broken)
    store.checkForChanges()
    expect(store.get().n).toBe(7)
    expect(store.health()).toMatchObject({ ok: false, errors: ['n must be a non-negative number'] })
    await expect(store.update((d) => ({ ...d, n: 8 }))).rejects.toBeInstanceOf(DefinitionsInvalidError)
    expect(fs.readFileSync(file, 'utf8')).toBe(broken)

    handEdit('{ not json')
    store.checkForChanges()
    expect(store.health().errors[0]).toMatch(/not valid JSON/)

    handEdit(JSON.stringify({ version: 1, n: 9, items: [] }))
    store.checkForChanges()
    expect(store.health().ok).toBe(true)
    expect((await store.update((d) => ({ ...d, n: 10 }))).n).toBe(10)
  })

  it('starts unhealthy with the empty value when the file is invalid at startup', () => {
    fs.writeFileSync(file, '{"version": 2}')
    const store = createJsonStore(counterStoreOptions(file))
    expect(store.health().ok).toBe(false)
    expect(store.get()).toEqual({ version: 1, n: 0, items: [] })
    expect(fs.readFileSync(file, 'utf8')).toBe('{"version": 2}')
  })

  it('rejects an update whose result fails validation, writing nothing', async () => {
    const store = createJsonStore(counterStoreOptions(file))
    const before = fs.readFileSync(file, 'utf8')
    await expect(store.update((d) => ({ ...d, n: -5 }))).rejects.toBeInstanceOf(ValidationFailedError)
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
    expect(store.get().n).toBe(0)
  })

  it('applies concurrent updates in order without losing any', async () => {
    const store = createJsonStore(counterStoreOptions(file))
    await Promise.all(Array.from({ length: 30 }, (_, i) => store.update((d) => ({ ...d, n: d.n + 1, items: [...d.items, `u${i}`] }))))
    const final = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(final.n).toBe(30)
    expect(final.items).toEqual(Array.from({ length: 30 }, (_, i) => `u${i}`))
  })

  it('a failed update does not block later ones', async () => {
    const store = createJsonStore(counterStoreOptions(file))
    await expect(
      store.update(() => {
        throw new Error('abort')
      }),
    ).rejects.toThrow('abort')
    expect((await store.update((d) => ({ ...d, n: 1 }))).n).toBe(1)
  })

  it('never leaves a torn file when the writer is SIGKILLed mid-write (50 times)', async () => {
    const writer = path.join(ROOT, 'tests', 'helpers', 'json-writer.ts')
    let maxN = 0
    for (let i = 0; i < 50; i++) {
      // `node --import tsx` runs the script in THIS process; the tsx CLI would fork a
      // grandchild that survives SIGKILL of the wrapper.
      const child = spawn(process.execPath, ['--import', 'tsx', writer, file], { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] })
      await new Promise<void>((resolve, reject) => {
        child.stdout!.on('data', (d) => d.toString().includes('ready') && resolve())
        child.on('exit', (code) => reject(new Error(`writer exited early (${code})`)))
      })
      await new Promise((r) => setTimeout(r, 5 + Math.random() * 60))
      const exited = new Promise((r) => child.once('exit', r))
      child.kill('SIGKILL')
      await exited
      const result = validateCounter(JSON.parse(fs.readFileSync(file, 'utf8')))
      expect(result.errors).toEqual([])
      maxN = Math.max(maxN, result.value!.n)
    }
    expect(maxN).toBeGreaterThan(0) // the writer really was writing when killed
    expect(fs.readdirSync(dir).filter((f) => f.includes('.tmp-')).length).toBeLessThanOrEqual(50)
  }, 180_000)
})
