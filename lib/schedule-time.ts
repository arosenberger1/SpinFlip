/**
 * When a scheduled task runs. Times are wall-clock
 * times in the task's IANA zone; conversion uses Intl only (no dependency) and
 * never the process's own time zone, so WSL running in UTC doesn't matter.
 *
 * Daylight saving:
 * - a wall time that doesn't exist that day (spring forward) runs at the first
 *   minute after the gap, i.e. the moment the clocks jump;
 * - a wall time that occurs twice (fall back) runs once, at the first occurrence.
 */
import type { ScheduledTask, Weekday } from '@shared/types'
import { WEEKDAYS } from '@shared/constants'

type Schedule = Pick<ScheduledTask, 'time' | 'days' | 'timeZone'>

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const formatters = new Map<string, Intl.DateTimeFormat>()
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
    formatters.set(timeZone, f)
  }
  return f
}

/** The wall clock in `timeZone` at `ms`, as if that wall clock were UTC (ms since epoch). */
function wallAsUtc(ms: number, timeZone: string): number {
  const p: Record<string, number> = {}
  for (const { type, value } of formatter(timeZone).formatToParts(new Date(ms))) {
    if (type !== 'literal') p[type] = Number(value)
  }
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
}

/** The zone's UTC offset at `ms`, in ms (positive east of Greenwich), to the minute. */
function offsetAt(ms: number, timeZone: string): number {
  const whole = Math.floor(ms / 1000) * 1000
  return wallAsUtc(whole, timeZone) - whole
}

/**
 * The instant of wall time `wall` (a UTC-encoded local date and time) in
 * `timeZone`, applying the daylight-saving rules above.
 */
export function wallToInstant(wall: number, timeZone: string): number {
  // At most one offset change happens within a day and a half of any wall time.
  const offsets = new Set([offsetAt(wall - 36 * HOUR, timeZone), offsetAt(wall + 36 * HOUR, timeZone)])
  const exact = [...offsets].map((o) => wall - o).filter((t) => wallAsUtc(t, timeZone) === wall)
  if (exact.length) return Math.min(...exact) // fall back: the first occurrence
  // Spring forward: no instant shows this wall time. Run when the clocks jump,
  // the first instant whose offset is the later (larger) one.
  const [early, late] = [...offsets].sort((a, b) => a - b)
  let lo = wall - late // still before the jump
  let hi = wall - early // already after it
  while (hi - lo > MINUTE) {
    const mid = lo + Math.floor((hi - lo) / 2 / MINUTE) * MINUTE
    if (offsetAt(mid, timeZone) === late) hi = mid
    else lo = mid
  }
  return hi
}

/** `HH:MM` → minutes after midnight. */
function minutesOf(time: string): number {
  const [h, m] = time.split(':').map(Number)
  return h * 60 + m
}

/** The weekday of a UTC-encoded calendar date. */
function weekdayOf(date: number): Weekday {
  return WEEKDAYS[(new Date(date).getUTCDay() + 6) % 7] // getUTCDay: 0 = Sunday
}

/** The local calendar date (UTC-encoded midnight) in `timeZone` at `ms`. */
function localDate(ms: number, timeZone: string): number {
  const w = wallAsUtc(ms, timeZone)
  return w - (((w % DAY) + DAY) % DAY)
}

/** Scheduled instants on local dates from `first` stepping `step` days, `count` dates in all. */
function* runsFrom(task: Schedule, first: number, step: 1 | -1, count: number): Generator<number> {
  const at = minutesOf(task.time) * MINUTE
  for (let i = 0; i < count; i++) {
    const date = first + step * i * DAY
    if (task.days.includes(weekdayOf(date))) yield wallToInstant(date + at, task.timeZone)
  }
}

/** The first scheduled instant strictly after `instant` (ms since epoch). */
export function nextRunAfter(task: Schedule, instant: number): number {
  // From yesterday (a date's run can't precede the previous date's) through 8 days ahead.
  let best = Infinity
  for (const t of runsFrom(task, localDate(instant, task.timeZone) - DAY, 1, 10)) {
    if (t > instant && t < best) best = t
  }
  if (best === Infinity) throw new Error(`no run within 10 days for days ${task.days.join(',')}`)
  return best
}

/** The most recent scheduled instant at or before `instant` (ms since epoch). */
export function latestDueAtOrBefore(task: Schedule, instant: number): number {
  let best = -Infinity
  for (const t of runsFrom(task, localDate(instant, task.timeZone) + DAY, -1, 10)) {
    if (t <= instant && t > best) best = t
  }
  if (best === -Infinity) throw new Error(`no run within 10 days for days ${task.days.join(',')}`)
  return best
}
