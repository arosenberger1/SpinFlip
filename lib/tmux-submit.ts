/**
 * Type a prompt into a CLI's composer in tmux and confirm it was SUBMITTED.
 *
 * `submitWithConfirm` clears the composer, types the text, waits for arrival, then
 * presses Enter. It retries Enter while the composer visibly holds the prompt
 * and switches to capture-only polling if the composer disappears.
 * The predicates are pure and tested against real `tmux capture-pane` fixtures;
 * the primitive drives an injected `Transport` (lib/agent-runtime.ts).
 */

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

// ── Transport ───────────────────────────────────────────────────────────────

/**
 * The tmux operations submitWithConfirm needs. `sendKey` takes a NAMED tmux key
 * (`Enter`, `C-u`), not literal text; `sendText` types literal text and never submits.
 */
export interface Transport {
  /** Type literal text into the composer. MUST NOT submit (no trailing Enter). */
  sendText(keys: string): Promise<void>
  /** Send a single NAMED tmux key. */
  sendKey(key: 'Enter' | 'C-u'): Promise<void>
  /** Capture the whole visible pane without scrollback (empty string on error). */
  capturePane(): Promise<string>
  /** Stable identifier for logs and the pane-write mutex key (e.g. `tmux/alice`). */
  readonly targetLabel: string
}

// ── Program kinds ─────────────────────────────────────────────────────────────

/** Claude and Codex share composer markers but report running turns differently. */
export type ProgramKind = 'claude' | 'codex' | 'cursor' | 'fake'

// ── Shared marker helpers ─────────────────────────────────────────────────────

// Prompt-marker glyphs that begin a claude/codex TUI input/echo line. Codex
// renders its composer (and the transcript echo of a submitted prompt) with
// U+203A '›'; '❯' covers other AI-CLI composers. Kept narrow so a stray
// transcript line can't be misread as the live composer.
const PROMPT_MARKERS = ['›', '❯']

/**
 * The slice of `keys` we expect to see on the live composer line while the text
 * is still unsent. First line only — a newline never lands on one rendered
 * composer line, so a slice spanning newlines could never match (= a false
 * "submitted" = stuck agent). Short enough (< minimum plausible composer width)
 * that composer wrapping / a narrow pane can't truncate it before the match.
 */
export function composerHeadSlice(keys: string): string {
  const firstLine = (keys.split('\n')[0] ?? '').trim()
  const SLICE = 22
  return firstLine.length <= SLICE ? firstLine : firstLine.slice(0, SLICE)
}

/**
 * The mirror of composerHeadSlice anchored at the END of `keys` — the last chars of
 * the LAST non-empty line. Needed because a CLI WRAPS a long prompt and scrolls its
 * composer to show only the END (cursor at the tail), so the head can scroll off
 * entirely; the tail is what stays on screen. Last line only, for the same reason
 * head is first-line only.
 */
export function composerTailSlice(keys: string): string {
  const lines = keys
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
  const lastLine = lines.length ? lines[lines.length - 1] : ''
  const SLICE = 22
  return lastLine.length <= SLICE ? lastLine : lastLine.slice(-SLICE)
}

/** Strip a leading claude/codex prompt marker from a line; null if none. */
function stripPromptMarker(line: string): string | null {
  const t = line.trimStart()
  for (const marker of PROMPT_MARKERS) {
    if (t.startsWith(marker)) return t.slice(marker.length).trimStart()
  }
  return null
}

// ── claude / codex predicates ─────────────────────────────────────────────────

/**
 * claude COLLAPSES a large paste into a placeholder — `[Pasted text #1 +121 lines]` —
 * replacing EVERY character of the payload on screen, head and tail alike.
 *
 * Captured live (claude 2.1.215 / tmux 3.3a) via the production typing path
 * (`tmux send-keys -l`); see tests/fixtures/claude-submit/collapse-*.txt. `#N` is a
 * SESSION-scoped paste counter (it increments per paste, so it says nothing about
 * WHICH payload landed); `+M` is the payload's NEWLINE count (verified: a 122-line
 * payload renders `+121`, a 60-line payload `+59`).
 *
 * A SINGLE-LINE paste over about 800 characters collapses too, but with no count:
 * `[Pasted text #1]` (claude 2.1.331 / tmux 3.4, captured 2026-11-30; fixture
 * collapse-single-line-unsent.txt). SpinFlip's wake prompt is one line (the brief
 * line and the default start prompt are joined with spaces), so a long start prompt
 * renders exactly like this. Requiring ` +M lines` here meant arrival was never
 * proven, Enter was never pressed, and the agent was left at needs-attention.
 *
 * WHY WE DO NOT GATE ON `+M`: binding arrival to an exact line count would be a
 * stronger identity check, but the failure direction is wrong. If claude's counting
 * ever shifts by one (trailing newline, CRLF), an equality gate silently stops
 * proving arrival: Enter never fires and the prompt sits unsent. A shape match cannot fail that way. The count relationship is asserted in
 * the fixture test instead, so a change in claude's rendering surfaces as a RED test
 * rather than as withheld submits in production.
 */
const CLAUDE_PASTE_PLACEHOLDER_RE = /\[Pasted text #\d+(?: \+\d+ lines?)?\]/

/**
 * True iff claude's/codex's LIVE composer still holds our text (unsent) — matching the
 * `head` OR the `tail` slice.
 *
 * WHY TAIL-AWARE NOW: a long single-line prompt WRAPS across the composer and claude
 * scrolls the box to the cursor, so the HEAD can scroll off the top and only the tail
 * stays visible. Head-only then wrongly reported "never landed" and the start prompt
 * was never submitted (a 757-char wake prompt, verified live: head visible in 0 of 116
 * frames while the full text was held). The earlier "head-only is production-verified, they don't tail-scroll" note held
 * only for short/warm prompts; a heavy cold-start long prompt falsified it.
 *
 * ECHO-IMMUNITY (LOAD-BEARING — claude has NO box to scope by, unlike cursor's
 * half-block box): this binds STRICTLY to the LIVE-COMPOSER BLOCK = the bottom-most `›`/`❯`
 * marker line PLUS its wrapped continuation rows physically BELOW it, and NEVER looks at
 * a marker line ABOVE the bottom-most. A prior-turn transcript echo renders as a marker
 * line carrying head AND tail ABOVE the live composer; matching it would flip
 * `!holdsText` false in isSubmitConfirmed — and the cleared fallback makes
 * `!holdsText` its submitted signal → confirm never fires → retry Enter →
 * DOUBLE-DISPATCH. Binding to the bottom-most marker and scanning only DOWNWARD keeps the
 * echo (and, for a long echo, all its wrapped rows, which stay above the live composer)
 * structurally out of scope. (Covered by the echo-safety test: both composerHoldsText
 * false AND isSubmitConfirmed true on an echo-above/empty-composer-below pane.)
 */
/**
 * Claude's FULLSCREEN renderer (`/tui fullscreen`, CLAUDE_CODE_NO_FLICKER=1; 2.1.332)
 * caps the composer's height when the terminal is short, scrolls it to the cursor and
 * turns a border into a scroll hint: `─── ↑ 2 more ───` on top when rows are hidden
 * above (the `❯` line among them), `─── ↓ 2 more ───` at the bottom for rows hidden
 * below (fixtures fullscreen-*.txt, 107x20). A browser terminal attached to the session
 * resizes it that small. Without the `↑` border the composer was invisible to these
 * predicates: arrival was never proven, Enter never pressed, and the 2 s re-type was
 * appended to the first copy.
 */
const CLAUDE_SCROLL_BORDER = /^─{3,} ([↑↓]) (\d+) more ─*$/
const CLAUDE_BORDER = /^[─-╿]{3,}$/

interface ClaudeComposerBlock {
  /** The visible rows: the marker line's content (marker stripped) and the rows below it. */
  rows: string[]
  /** A border (plain or `↓ N more`) closed it; with none (codex) it runs to the end of the capture. */
  closed: boolean
  /** Rows scrolled out of view above and below (fullscreen renderer). */
  hidden: number
}

/**
 * The rows of claude's LIVE-COMPOSER BLOCK: the bottom-most `›`/`❯` marker line (marker
 * stripped) plus its wrapped continuation rows physically BELOW it, stopping at the box
 * bottom-border or a second marker — never upward. When a `↑ N more` border is below the
 * bottom-most marker, the marker line is scrolled away and the block starts under that
 * border instead (any marker above it is transcript). Null when neither shows.
 */
function claudeComposerBlock(paneTail: string): ClaudeComposerBlock | null {
  const lines = paneTail.split('\n')
  // Bottom-most marker line = the live composer input line (never a marker above it).
  let mIdx = -1
  let upIdx = -1
  let hidden = 0
  for (let i = lines.length - 1; i >= 0 && mIdx < 0; i--) {
    if (stripPromptMarker(lines[i]) !== null) mIdx = i
    else if (upIdx < 0) {
      const m = CLAUDE_SCROLL_BORDER.exec(lines[i].trim())
      if (m && m[1] === '↑') {
        upIdx = i
        hidden = Number(m[2])
      }
    }
  }
  let rows: string[]
  let from: number
  if (upIdx > mIdx) {
    rows = []
    from = upIdx + 1
  } else if (mIdx >= 0) {
    rows = [stripPromptMarker(lines[mIdx]) as string]
    from = mIdx + 1
    hidden = 0
  } else {
    return null
  }
  for (let i = from; i < lines.length; i++) {
    const t = lines[i].trim()
    if (CLAUDE_BORDER.test(t)) return { rows, closed: true, hidden }
    const scroll = CLAUDE_SCROLL_BORDER.exec(t)
    if (scroll && scroll[1] === '↓') return { rows, closed: true, hidden: hidden + Number(scroll[2]) }
    if (stripPromptMarker(lines[i]) !== null) break // a second marker ≠ continuation
    rows.push(t)
  }
  return { rows, closed: false, hidden }
}

/** How many rows claude's (or codex's) live composer spans, hidden ones included; 0 when none shows. */
function claudeComposerRows(paneTail: string): number {
  const block = claudeComposerBlock(paneTail)
  if (!block) return 0
  const rows = [...block.rows]
  // Without a border the block runs into the pane's empty bottom rows; they aren't input.
  if (!block.closed) while (rows.length > 1 && rows[rows.length - 1] === '') rows.pop()
  return rows.length + block.hidden
}

function claudeHoldsText(paneTail: string, head: string, tail: string): boolean {
  const found = claudeComposerBlock(paneTail)
  if (!found) return false
  const parts = found.rows
  // Terminal word-wrap consumed single spaces at the row breaks, so rejoin with a space
  // and collapse whitespace — a head/tail slice that straddles a wrap boundary (e.g.
  // "…Report only" | "verified findings.") is then matchable against the reconstructed line.
  const block = parts.join(' ').replace(/\s+/g, ' ').trim()

  // A COLLAPSED paste renders as `[Pasted text #N +M lines]` INSTEAD of our
  // characters, so the head/tail match below can never fire and arrival was never
  // proven → Enter was never pressed. The semantic this predicate answers is
  // "is the live composer holding an unsent payload", NOT "is our text echoed
  // on screen"; a placeholder answers that question affirmatively.
  //
  // NON-VACUITY — this is the whole risk of loosening an arrival check, so be
  // precise about what makes it discriminating:
  //   1. It is scoped to `block`, the LIVE-COMPOSER BLOCK (bottom-most marker line
  //      plus the wrapped rows physically below it) — the same scoping the literal
  //      match uses, and for the same reason. A placeholder anywhere else on the
  //      pane is out of scope by construction.
  //   2. Nothing landed => the composer is EMPTY => `block` is empty => no match.
  //      A killed/dead pane captures empty and returns false here.
  //   3. Empirically the placeholder cannot appear as a prior-turn echo at all:
  //      once submitted, claude renders the transcript with the payload EXPANDED
  //      to literal text (fixture collapse-echo-above-empty-composer.txt contains
  //      zero "Pasted text"). Scoping to the live block does not RELY on that —
  //      it holds structurally even if a future claude echoes placeholders — but
  //      the two together are why this cannot go vacuously green.
  //
  // This equally keeps isSubmitConfirmed honest. Before this fix, holdsText was
  // false for a collapsed paste sitting UNSENT, so the cleared fallback
  // (`arrivalProven && !holdsText`) reported SUBMITTED for a prompt that had not
  // been sent — a silently lost message. Making the placeholder count as "held"
  // is what makes the cleared-fallback mean "it was there and now it is gone".
  if (CLAUDE_PASTE_PLACEHOLDER_RE.test(block)) return true

  const h = head.replace(/\s+/g, ' ').trim()
  const tl = tail.replace(/\s+/g, ' ').trim()
  return (h !== '' && block.includes(h)) || (tl !== '' && block.includes(tl))
}

// ── cursor predicates ─────────────────────────────────────────────────────────

// cursor-agent (2026.11.22, captured live; tests/fixtures/cursor-prompts/) draws its
// composer as a half-block box: a `▄▄▄…` top border, the input line starting with
// `→`, then a `▀▀▀…` bottom border (the status line sits below it). Its permission
// prompt ALSO uses `→`, as the selection cursor (`→ Run (once) (y)`), but outside any
// box, and the transcript echo of a submitted prompt has no marker at all. So the
// composer is identified by the box, never by the glyph alone.
const CURSOR_COMPOSER_MARKER = '→'
const CURSOR_BOX_TOP = /^\s*▄{3,}/
const CURSOR_BOX_BOTTOM = /^\s*▀{3,}/

/** The lines inside the bottom-most `▄…`/`▀…` box, or null when there is no box. */
function cursorComposerLines(paneTail: string): string[] | null {
  const lines = paneTail.split('\n')
  let bottom = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (CURSOR_BOX_BOTTOM.test(lines[i])) {
      bottom = i
      break
    }
  }
  if (bottom < 0) return null
  for (let i = bottom - 1; i >= 0; i--) {
    if (CURSOR_BOX_TOP.test(lines[i])) return lines.slice(i + 1, bottom)
  }
  return null
}

/** Rows from cursor's `→` input line to the bottom of its box; 0 when there is no composer. */
function cursorComposerRows(paneTail: string): number {
  const inside = cursorComposerLines(paneTail)
  const start = inside ? inside.findIndex((l) => l.trimStart().startsWith(CURSOR_COMPOSER_MARKER)) : -1
  return inside && start >= 0 ? inside.length - start : 0
}

/**
 * True iff the live composer box holds `head` OR `tail`. The input line's right
 * side can carry an affordance (`ctrl+c to stop`) and placeholders such as
 * "Plan, search, build anything" or "Add a follow-up" sit on the same line; a
 * substring match on our own slices is unaffected by either.
 */
function cursorHoldsText(paneTail: string, head: string, tail: string): boolean {
  const inside = cursorComposerLines(paneTail)
  if (!inside) return false
  const start = inside.findIndex((l) => l.trimStart().startsWith(CURSOR_COMPOSER_MARKER))
  if (start < 0) return false
  const block = inside
    .slice(start)
    .map((l, i) => (i === 0 ? l.trimStart().slice(CURSOR_COMPOSER_MARKER.length) : l).trim())
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  const h = head.replace(/\s+/g, ' ').trim()
  const tl = tail.replace(/\s+/g, ' ').trim()
  return (h !== '' && block.includes(h)) || (tl !== '' && block.includes(tl))
}

// ── Per-program spec ──────────────────────────────────────────────────────────

interface ProgramSpec {
  /** Does the live composer still hold our text (unsent)? Given the `head` and `tail` slices. */
  holdsText(paneTail: string, head: string, tail: string): boolean
  /** Rows the live composer spans (0 when none shows), so clearComposer knows how many `C-u` presses it takes. */
  composerRows(paneTail: string): number
}

const MARKER_COMPOSER: ProgramSpec = { holdsText: claudeHoldsText, composerRows: claudeComposerRows }

const PROGRAMS: Record<ProgramKind, ProgramSpec> = {
  claude: MARKER_COMPOSER,
  codex: MARKER_COMPOSER,
  fake: MARKER_COMPOSER,
  cursor: {
    holdsText: cursorHoldsText,
    composerRows: cursorComposerRows,
  },
}

// Codex's captured default status line uses " · ". SpinFlip's configured
// status provider separates its fields with " | " (bin/spinflip-statusline.mjs).
const CODEX_STATUS_LINE = /^[ \t]+[^\s|].* (?:·|\|) \S/
const CODEX_MENU_CONTROLS = /^[ \t]+(?:press )?enter\b.*\besc\b/i

function composerIsVisible(program: ProgramKind, pane: string): boolean {
  if (program === 'claude') {
    // Transcript echoes and selection cursors can also start with ❯.
    return claudeComposerBlock(pane)?.closed === true
  }
  if (program === 'codex') {
    const lines = pane.trimEnd().split('\n')
    const marker = lines.findLastIndex((line) => line.trimStart().startsWith('›'))
    if (marker < 0) return false
    // The status line is last. Input can wrap and hints can add rows before it.
    // Require a gap below the marker and reject menu controls and table rows.
    const below = lines.slice(marker + 1)
    const footer = below.pop() ?? ''
    return CODEX_STATUS_LINE.test(footer) && !footer.endsWith('|') && below.some((line) => line.trim() === '') && !CODEX_MENU_CONTROLS.test(footer)
  }
  return composerRows(program, pane) > 0
}

// ── Public predicates (program-dispatched) ────────────────────────────────────

/**
 * True iff OUR text is currently sitting UNSENT in `program`'s live composer.
 * The pre-Enter arrival signal + the inverse of the submit signal. Anchoring on
 * our own head-slice is what lets the loop tell a dropped paste (never arrived)
 * from a real submit (arrived then cleared).
 */
export function composerHoldsText(program: ProgramKind, paneTail: string, keys: string): boolean {
  if (!paneTail || !paneTail.trim()) return false
  const head = composerHeadSlice(keys)
  if (!head) return false
  return PROGRAMS[program].holdsText(paneTail, head, composerTailSlice(keys))
}

type ComposerState = 'missing' | 'held' | 'released'

function readComposerState(program: ProgramKind, pane: string, keys: string): ComposerState {
  if (!composerIsVisible(program, pane)) return 'missing'
  return composerHoldsText(program, pane, keys) ? 'held' : 'released'
}

/** A visible composer must have released our text. Searching only its input
 * excludes earlier transcript echoes. Prior arrival or a running turn supplies
 * the remaining evidence for confirmation. */
export function isSubmitConfirmed(program: ProgramKind, paneTail: string, keys: string, arrivalProven: boolean): boolean {
  return readComposerState(program, paneTail, keys) === 'released' && (paneShowsTurnRunning(program, paneTail) || arrivalProven)
}

const SPINNER = '[\\u2720-\\u274F\\u00B7*]'
// Claude's spinner moves as tool output or feedback changes the layout, so scan
// the whole visible pane. Anchor each pattern to a line to reject prose quotes.
// The spinner rotates through sparkle glyphs, middle dot and asterisk. The ●
// response bullet is outside that class.
const CLAUDE_BUSY_LINES = [
  new RegExp(`^\\s*${SPINNER}\\s*\\w+ing[.…]`),
  /^\s*⎿\s*Running[.…]/,
  new RegExp(`^\\s*${SPINNER}.*[↓↑]\\s*[\\d.]+k?\\s+tokens`, 'i'),
  new RegExp(`^\\s*${SPINNER}.*esc to interrupt`, 'i'),
  new RegExp(`^\\s*${SPINNER}.*\\[\\d+/\\d+\\]`),
]
// The Codex fixtures capture the timer in seconds. Accept longer timer shapes
// conservatively. A live capture of a turn longer than 60 s would verify them.
const CODEX_BUSY_LINE = /^\s*• .+ \((?:\d+h )?(?:\d+m )?\d+s • esc to interrupt\)\s*$/
// Capture: cursor-prompts/negative-working.txt. The stop hint is right-aligned.
const CURSOR_BUSY_LINE = /^\s*→.*\s+ctrl\+c to stop\s*$/

/**
 * Inspect the visible pane for the provider's running-turn line. Claude and
 * Codex render it above the input, where its offset can change as the pane
 * redraws. Cursor puts it on the input row inside the composer box.
 */
export function paneShowsTurnRunning(program: ProgramKind, paneTail: string): boolean {
  if (program === 'cursor') {
    const input = cursorComposerLines(paneTail)?.find((line) => line.trimStart().startsWith(CURSOR_COMPOSER_MARKER))
    return input !== undefined && CURSOR_BUSY_LINE.test(input)
  }

  const patterns = program === 'codex' ? [CODEX_BUSY_LINE] : CLAUDE_BUSY_LINES
  return paneTail.split('\n').some((line) => patterns.some((pattern) => pattern.test(line)))
}

// ── Per-target pane-write mutex ───────────────────────────────────────────────

// Serialize SpinFlip's readiness probes and submitWithConfirm calls on one pane, so
// one's C-u/typing/Enter cannot interleave another's capture→Enter→capture confirm
// loop. Keyed by targetLabel. Lifecycle writes (the launch line, exit keys) and the
// operator's browser input do not take this lock.
const paneLocks = new Map<string, Promise<unknown>>()

export async function withPaneLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = paneLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  // Capture the EXACT tail object we store, so the finally can compare identity
  // against it. (A fresh `prev.then(() => gate)` in the finally is a DIFFERENT
  // promise object → `===` never matches → the entry would leak per targetLabel.)
  const tail = prev.then(() => gate)
  paneLocks.set(key, tail)
  try {
    await prev.catch(() => {}) // wait our turn; predecessor errors don't block us
    return await fn()
  } finally {
    release()
    // Drop the map entry only if we're STILL the tail — i.e. no later caller has
    // chained on and replaced it. A queued successor sets its own tail
    // synchronously on entry, so this identity check stays correct under contention.
    if (paneLocks.get(key) === tail) paneLocks.delete(key)
  }
}

/** Test/observability hook: number of live per-target pane locks (must drain to 0). */
export function paneLockCount(): number {
  return paneLocks.size
}

// ── The primitive ─────────────────────────────────────────────────────────────

export interface SubmitOptions {
  program: ProgramKind
  /** Wall-clock budget for arrival plus the confirm-retry loop. SOFT: a final
   * in-flight Enter+capture may modestly exceed it. */
  deadlineMs: number
  /** Pre-Enter settle gaps, growing per attempt (paste-ingest scales with size). */
  backoffsMs?: number[]
  /** Post-Enter TUI-transition wait before judging the pane. */
  reactMs?: number
  /** Test-only: override the arrival-poll backoff schedule (prod uses DEFAULT_ARRIVAL_BACKOFFS_MS). */
  arrivalBackoffsMs?: number[]
  log?: (msg: string) => void
}

const DEFAULT_BACKOFFS_MS = [150, 300, 600, 1200]
const DEFAULT_REACT_MS = 150
// Arrival-poll (patient gate) schedule — grows then holds at the last value
// (Math.min-clamped) until the arrival deadline. Mirrors the submit-retry backoff.
const DEFAULT_ARRIVAL_BACKOFFS_MS = [150, 300, 600, 1200]
// Reserve of opts.deadlineMs kept for the Enter-confirm loop so arrival patience
// can't starve it.
const SUBMIT_FLOOR_MS = 2_500
// Floor on the arrival budget for tight (recovery) deadlines.
const MIN_ARRIVAL_MS = 3_000
// No-show window before treating a missing paste as a genuine drop (vs a slow paint).
const RETYPE_GRACE_MS = 2_000

/** Most `C-u` presses one clearComposer round sends (a runaway count can't flood the pane). */
const MAX_CLEAR_PRESSES = 40
/** Rounds of count-then-clear before giving up; each round re-reads the composer. */
const MAX_CLEAR_ROUNDS = 3

/** Rows `program`'s live composer spans in `paneTail` (0 when none shows). */
export function composerRows(program: ProgramKind, paneTail: string): number {
  return PROGRAMS[program].composerRows(paneTail)
}

/**
 * Empty the live composer. `C-u` deletes back to the start of the current SCREEN ROW
 * only, in claude 2.1.331, codex 0.172.0 and cursor-agent 2026.11.22 alike (checked
 * live 2026-11-30): a wrapped prompt loses one row per press, and a multi-line one
 * needs a second press per line to remove the line break. A single `C-u` therefore
 * left most of a long or multi-line entry behind, and the next text was appended to
 * it. So: count the composer's rows, press `C-u` twice per row (once when it spans a
 * single row), and repeat while more than one row is left and the last round shrank
 * it (rows that a round didn't remove aren't input, e.g. output below an unbordered
 * composer). Extra presses on an empty composer do nothing. Emptiness itself can't be
 * read from the pane: claude shows a placeholder hint (`Try "…"`) in an empty
 * composer, which a plain capture can't tell from typed text.
 */
export async function clearComposer(t: Transport, program: ProgramKind, reactMs = DEFAULT_REACT_MS): Promise<void> {
  let previous = Infinity
  for (let round = 0; round < MAX_CLEAR_ROUNDS; round++) {
    const rows = composerRows(program, await t.capturePane())
    if (rows > 1 && rows >= previous) return // no progress: what's left isn't ours to clear
    previous = rows
    const presses = rows <= 1 ? 1 : Math.min(2 * rows, MAX_CLEAR_PRESSES)
    for (let i = 0; i < presses; i++) await t.sendKey('C-u')
    if (rows <= 1) return
    await sleep(reactMs)
  }
}

/**
 * Prove that a TUI composer is accepting keystrokes without submitting anything.
 *
 * Seeing a prompt glyph is insufficient: Claude and Codex can
 * paint a composer before its input handler is ready, and a shell prompt can look
 * deceptively similar. Type a benign token, require it inside the live composer,
 * then clear it without pressing Enter.
 */
export async function probeTransportInputReady(transport: Transport, program: ProgramKind = 'claude'): Promise<boolean> {
  return await withPaneLock(transport.targetLabel, async () => {
    const probe = 'sf-ready-probe'
    await transport.sendText(probe)
    await sleep(DEFAULT_REACT_MS)
    const landed = composerHoldsText(program, await transport.capturePane(), probe)
    // Harmless if the TUI ignored the token; also clears a shell input buffer if
    // the CLI has not taken over the pane yet.
    await transport.sendKey('C-u')
    return landed
  })
}

type SubmitOutcome = 'confirmed' | 'not-sent' | 'unconfirmed'

/** Submit under the pane lock. Retry delivery only on 'not-sent'. */
export async function submitWithConfirm(transport: Transport, keys: string, opts: SubmitOptions): Promise<SubmitOutcome> {
  return withPaneLock(transport.targetLabel, () => submitWithConfirmUnlocked(transport, keys, opts))
}

async function submitWithConfirmUnlocked(t: Transport, keys: string, opts: SubmitOptions): Promise<SubmitOutcome> {
  const { program } = opts
  const reactMs = opts.reactMs ?? DEFAULT_REACT_MS
  const log = opts.log ?? (() => {})
  const type = async () => {
    if (keys.length > 0) await t.sendText(keys)
  }

  // ── Type ────────────────────────────────────────────────────────────────────
  await clearComposer(t, program, reactMs) // truly-empty composer so the paste never concatenates
  await type()

  // ── Arrival gate (patient) ──────────────────────────────────────────────────
  // Confirm OUR text LANDED before any Enter. A paste that raced a still-booting
  // TUI drops silently and a bare Enter can't recover it — but a LARGE paste on a
  // heavy cold-start renders/reflows into the composer box SLOWLY (the bytes are
  // there, the paint lags), so a fixed ~300ms check wrongly reports "never landed"
  // and bails pre-Enter, leaving the prompt sitting unsent. Poll patiently
  // to a bounded arrival deadline — carved from opts.deadlineMs, reserving
  // SUBMIT_FLOOR_MS for the Enter loop below so patience can't starve it — so a
  // slow paint is waited out. Anchoring on our own head/tail also de-noises (a
  // streaming pane never holds our text).
  const arrivalBackoffs = opts.arrivalBackoffsMs ?? DEFAULT_ARRIVAL_BACKOFFS_MS
  const arrivalStart = Date.now()
  const arrivalDeadline = arrivalStart + Math.max(opts.deadlineMs - SUBMIT_FLOOR_MS, MIN_ARRIVAL_MS)
  let arrived = false
  let retyped = false
  for (let tick = 0; Date.now() < arrivalDeadline; tick++) {
    const wait = arrivalBackoffs[Math.min(tick, arrivalBackoffs.length - 1)]
    await sleep(Math.min(wait, arrivalDeadline - Date.now()))
    const pane = await t.capturePane()
    if (composerHoldsText(program, pane, keys)) {
      arrived = true
      break
    }
    // Genuine-drop recovery: re-type ONCE only if our text has NEVER appeared after
    // the grace (a slow paint shows within the grace). A collapsed
    // `[Pasted text #N +M lines]` paste counts as held, so it is never re-typed.
    if (!retyped && Date.now() - arrivalStart >= RETYPE_GRACE_MS) {
      retyped = true
      await clearComposer(t, program, reactMs)
      await type()
      log(`[submitWithConfirm] re-typed a dropped paste for ${t.targetLabel}`)
    }
  }
  if (!arrived) {
    log(
      `[submitWithConfirm] text never landed for ${t.targetLabel} after ${Date.now() - arrivalStart}ms (paste raced a not-ready TUI); unconfirmed for requeue`,
    )
    return 'not-sent'
  }

  // ── Submit-retry with the A→B confirmed signal ──────────────────────────────
  // Arrival is proven, so isSubmitConfirmed may use the cleared fallback in addition to the busy affordance. Run to the ORIGINAL
  // overall deadline, but never with less than SUBMIT_FLOOR_MS — so a WARM arrival
  // keeps the full Enter-confirm budget (no latency regression) while a SLOW
  // arrival still gets its reserved floor.
  const deadline = Math.max(Date.now() + SUBMIT_FLOOR_MS, arrivalStart + opts.deadlineMs)
  const observe = async () => readComposerState(program, await t.capturePane(), keys)
  let state: ComposerState = 'held'
  let enterCount = 0
  let uncertain = false
  try {
    for (const backoff of opts.backoffsMs ?? DEFAULT_BACKOFFS_MS) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      await sleep(Math.min(backoff, remaining))
      if (enterCount > 0) state = await observe()
      if (state !== 'held' || Date.now() >= deadline) break

      await t.sendKey('Enter')
      enterCount++
      await sleep(reactMs)
      state = await observe()
      if (state !== 'held') break
    }

    if (state === 'missing') {
      uncertain = true
      // A redraw or modal may hide a composer after a successful Enter.
      // Keep observing even if our text briefly reappears. Send no more keys.
      while (state !== 'released') {
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        await sleep(Math.min(DEFAULT_REACT_MS, remaining))
        state = await observe()
      }
    }
  } catch (error) {
    // After Enter, a failed retry guard or read cannot establish non-delivery.
    if (enterCount === 0) throw error
    uncertain = true
    log(`[submitWithConfirm] interrupted confirmation for ${t.targetLabel} after Enter`)
  }

  if (state === 'released') return 'confirmed'
  if (!uncertain) {
    log(`[submitWithConfirm] prompt still held for ${t.targetLabel} after ${enterCount} Enter attempt(s)`)
    return 'not-sent'
  }
  log(`[submitWithConfirm] SUBMIT UNCONFIRMED for ${t.targetLabel} after ${enterCount} Enter attempt(s). Check the pane before resubmitting.`)
  return 'unconfirmed'
}
