/**
 * Child process for the json-store crash test: rewrites the store as fast as it
 * can, forever, until the parent SIGKILLs it. Usage: tsx json-writer.ts <file>
 */
import { createJsonStore } from '@lib/json-store'
import { counterStoreOptions } from './json-store-fixture'

const file = process.argv[2]
const store = createJsonStore(counterStoreOptions(file))
process.stdout.write('ready\n')
let n = 0
for (;;) {
  await store.update((d) => {
    n++
    d.n = n
    // Vary the size so a torn write would show up as truncated JSON.
    d.items = Array.from({ length: 50 + (n % 200) }, (_, i) => `item-${n}-${i}`)
    return d
  })
}
