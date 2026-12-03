/**
 * Memory: checkpoint files per agent.
 * `spinflip brief` (lib/brief.ts) prints the latest.
 *
 * Checkpoints: $SPINFLIP_HOME/memory/<agent-id>/<UTC timestamp>-<id>.md, a
 * header SpinFlip writes (`key: value` lines between `---` markers) and the
 * agent's Markdown. The newest `checkpointsKept` files are kept.
 *
 * Every write is crash-safe.
 */
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import type { CheckpointMeta, CheckpointReason } from '@shared/types'
import { CHECKPOINT_SECTIONS, MAX_CHECKPOINT_CHARS } from '@shared/constants'
import { getConfig } from '@lib/config'
import { nowIso } from '@lib/db'
import { writeFileAtomic } from '@lib/json-store'
import { getSettings } from '@lib/settings'
import { scanSecrets } from '@lib/secret-scan'

const ID_RE = /^chk-[0-9a-f]{12}$/

export function newCheckpointId(): string {
  return `chk-${crypto.randomBytes(6).toString('hex')}`
}

export function isCheckpointId(s: unknown): s is string {
  return typeof s === 'string' && ID_RE.test(s)
}

function memoryDir(agentId: string): string {
  return path.join(getConfig().home, 'memory', path.basename(agentId))
}

/**
 * Every problem with a checkpoint's text, not just the first:
 * the `##` sections must be exactly CHECKPOINT_SECTIONS in order, the text at
 * most MAX_CHECKPOINT_CHARS, and no secrets.
 */
export function checkpointProblems(text: unknown): string[] {
  if (typeof text !== 'string' || !text.trim()) return ['the checkpoint is empty']
  const problems: string[] = []
  if (text.length > MAX_CHECKPOINT_CHARS) problems.push(`the checkpoint is ${text.length} characters; the limit is ${MAX_CHECKPOINT_CHARS}`)
  const found = [...text.matchAll(/^##[ \t]+(.+?)[ \t]*#*[ \t]*$/gm)].map((m) => m[1])
  const norm = (s: string) => s.trim().toLowerCase()
  const required = CHECKPOINT_SECTIONS.map(norm)
  for (const h of found) if (!required.includes(norm(h))) problems.push(`unknown section "## ${h}" (use ### inside a section)`)
  for (const r of CHECKPOINT_SECTIONS) if (!found.some((h) => norm(h) === norm(r))) problems.push(`missing section "## ${r}"`)
  const inOrder = found.map(norm).filter((h) => required.includes(h))
  if (new Set(inOrder).size !== inOrder.length) problems.push('a section appears more than once')
  else if (inOrder.length === required.length && inOrder.some((h, i) => h !== required[i])) {
    problems.push(`sections must be in this order: ${CHECKPOINT_SECTIONS.join(', ')}`)
  }
  for (const s of scanSecrets(text)) problems.push(`it contains ${s}; remove it and save again`)
  return problems
}

// ---------------------------------------------------------------------------
// Checkpoint files
// ---------------------------------------------------------------------------

const HEADER_KEYS = ['checkpoint', 'agent', 'session', 'reason', 'contextPct', 'createdAt'] as const

function render(meta: CheckpointMeta, text: string): string {
  const lines = [`checkpoint: ${meta.id}`, `agent: ${meta.agentId}`, `session: ${meta.sessionId}`, `reason: ${meta.reason}`]
  if (meta.contextPct !== undefined) lines.push(`contextPct: ${meta.contextPct}`)
  lines.push(`createdAt: ${meta.createdAt}`)
  return `---\n${lines.join('\n')}\n---\n${text.endsWith('\n') ? text : `${text}\n`}`
}

/** Split a checkpoint file into its header and body; null if it isn't one of ours. */
function parse(contents: string): { meta: CheckpointMeta; text: string } | null {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(contents)
  if (!m) return null
  const h: Record<string, string> = {}
  for (const line of m[1].split('\n')) {
    const i = line.indexOf(': ')
    if (i > 0 && (HEADER_KEYS as readonly string[]).includes(line.slice(0, i))) h[line.slice(0, i)] = line.slice(i + 2)
  }
  if (!isCheckpointId(h.checkpoint) || !h.agent || !h.createdAt) return null
  const meta: CheckpointMeta = {
    id: h.checkpoint,
    agentId: h.agent,
    sessionId: h.session ?? '',
    reason: (h.reason as CheckpointReason) ?? 'manual',
    createdAt: h.createdAt,
  }
  if (h.contextPct !== undefined && Number.isFinite(Number(h.contextPct))) meta.contextPct = Number(h.contextPct)
  return { meta, text: contents.slice(m[0].length) }
}

function checkpointFiles(agentId: string): string[] {
  try {
    return fs
      .readdirSync(memoryDir(agentId))
      .filter((f) => f.endsWith('.md') && !f.startsWith('.'))
      .sort()
      .reverse()
  } catch {
    return []
  }
}

/**
 * Store a checkpoint that has passed checkpointProblems(). Prunes to the
 * newest `checkpointsKept`. Returns its header fields.
 */
export function saveCheckpoint(
  agentId: string,
  input: { id: string; text: string; reason: CheckpointReason; sessionId: string; contextPct?: number },
): CheckpointMeta {
  const createdAt = nowIso()
  const meta: CheckpointMeta = { id: input.id, agentId, sessionId: input.sessionId, reason: input.reason, createdAt }
  if (input.contextPct !== undefined) meta.contextPct = Math.round(input.contextPct)
  const stamp = createdAt.replace(/[:.]/g, '-')
  writeFileAtomic(path.join(memoryDir(agentId), `${stamp}-${input.id}.md`), render(meta, input.text))
  for (const old of checkpointFiles(agentId).slice(getSettings().checkpointsKept)) fs.rmSync(path.join(memoryDir(agentId), old), { force: true })
  return meta
}

/** Header fields of the agent's checkpoints, newest first. */
export function listCheckpoints(agentId: string): CheckpointMeta[] {
  const out: CheckpointMeta[] = []
  for (const f of checkpointFiles(agentId)) {
    const p = readFile(path.join(memoryDir(agentId), f))
    if (p) out.push(p.meta)
  }
  return out
}

function readFile(file: string): { meta: CheckpointMeta; text: string } | null {
  try {
    return parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

export function readCheckpoint(agentId: string, id: string): { meta: CheckpointMeta; text: string } | null {
  if (!isCheckpointId(id)) return null
  const f = checkpointFiles(agentId).find((x) => x.endsWith(`-${id}.md`))
  return f ? readFile(path.join(memoryDir(agentId), f)) : null
}

export function latestCheckpoint(agentId: string): { meta: CheckpointMeta; text: string } | null {
  for (const f of checkpointFiles(agentId)) {
    const p = readFile(path.join(memoryDir(agentId), f))
    if (p) return p
  }
  return null
}

/** Delete an agent's memory folder (agent deletion); returns how many checkpoints went. */
export function deleteMemory(agentId: string): number {
  const n = checkpointFiles(agentId).length
  fs.rmSync(memoryDir(agentId), { recursive: true, force: true })
  return n
}

/** Whether the agent has a checkpoint to fetch. */
export function hasMemory(agentId: string): boolean {
  return !!latestCheckpoint(agentId)
}
