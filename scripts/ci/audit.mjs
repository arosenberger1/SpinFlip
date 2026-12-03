#!/usr/bin/env node
// Dependency audit gate.
//
//   node scripts/ci/audit.mjs --runtime   only the packages the server runs on (`dependencies`)
//   node scripts/ci/audit.mjs             every package, build and test tools included
//
// Fails (exit 1) on any high or critical advisory and lists the rest. `yarn audit`
// itself can't do this: its exit code reports every severity it found, whatever
// `--level` says.
import { spawnSync } from 'node:child_process'

const runtime = process.argv.includes('--runtime')
const FAIL_AT = new Set(['high', 'critical'])
const args = ['audit', '--json', ...(runtime ? ['--groups', 'dependencies'] : [])]
const r = spawnSync('yarn', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
if (r.error) {
  console.error(`audit: could not run yarn: ${r.error.message}`)
  process.exit(2)
}

const advisories = new Map() // id → { severity, module, title, url, paths }
let summary = null
for (const line of r.stdout.split('\n')) {
  if (!line.trim()) continue
  let item
  try {
    item = JSON.parse(line)
  } catch {
    continue
  }
  if (item.type === 'auditAdvisory') {
    const a = item.data.advisory
    const entry = advisories.get(a.id) ?? { severity: a.severity, module: a.module_name, title: a.title, url: a.url, paths: new Set() }
    entry.paths.add(item.data.resolution.path)
    advisories.set(a.id, entry)
  } else if (item.type === 'auditSummary') {
    summary = item.data
  } else if (item.type === 'error') {
    console.error(`audit: ${item.data}`)
    process.exit(2)
  }
}
if (!summary) {
  console.error(`audit: no summary from yarn audit (exit ${r.status})\n${r.stderr}`)
  process.exit(2)
}

const scope = runtime ? 'runtime packages' : 'all packages'
const order = ['critical', 'high', 'moderate', 'low', 'info']
const sorted = [...advisories.values()].sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity))
for (const a of sorted) {
  const via = [...a.paths].slice(0, 3).join(', ') + (a.paths.size > 3 ? `, +${a.paths.size - 3} more` : '')
  console.log(`${FAIL_AT.has(a.severity) ? 'FAIL' : 'note'} ${a.severity.padEnd(8)} ${a.module}: ${a.title} (${a.url}) via ${via}`)
}
const failing = sorted.filter((a) => FAIL_AT.has(a.severity)).length
console.log(`audit (${scope}): ${summary.totalDependencies} packages, ${advisories.size} advisories, ${failing} high or critical`)
process.exit(failing ? 1 : 0)
