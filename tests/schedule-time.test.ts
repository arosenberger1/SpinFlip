import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { latestDueAtOrBefore, nextRunAfter } from '@lib/schedule-time'
import type { Weekday } from '@shared/types'

// Expected instants were computed independently with Python's zoneinfo.
const DAILY: Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
const ms = (iso: string) => Date.parse(iso)
const iso = (t: number) => new Date(t).toISOString().replace('.000Z', 'Z')
const task = (time: string, timeZone: string, days: Weekday[] = DAILY) => ({ time, timeZone, days })

type Case = [label: string, t: ReturnType<typeof task>, after: string, next: string]

const NEXT: Case[] = [
  // UTC and weekday sets (2026-11-25 is a Wednesday).
  ['UTC daily, later today', task('09:00', 'UTC'), '2026-11-25T08:59:00Z', '2026-11-25T09:00:00Z'],
  ['UTC daily, strictly after', task('09:00', 'UTC'), '2026-11-25T09:00:00Z', '2026-11-26T09:00:00Z'],
  ['UTC Mon+Fri from Wednesday', task('09:00', 'UTC', ['mon', 'fri']), '2026-11-25T10:00:00Z', '2026-11-27T09:00:00Z'],
  ['UTC Mon+Fri from Friday 09:00', task('09:00', 'UTC', ['mon', 'fri']), '2026-11-27T09:00:00Z', '2026-11-30T09:00:00Z'],
  ['UTC Sunday only, a week later', task('23:30', 'UTC', ['sun']), '2026-11-29T23:30:00Z', '2026-12-06T23:30:00Z'],
  ['UTC midnight', task('00:00', 'UTC'), '2026-12-31T23:59:59Z', '2027-01-01T00:00:00Z'],
  // Chicago, ordinary days either side of spring forward (CST -6 → CDT -5 on 2026-03-08).
  ['Chicago 09:00 the day before the change', task('09:00', 'America/Chicago'), '2026-03-07T12:00:00Z', '2026-03-07T15:00:00Z'],
  ['Chicago 09:00 on the change day', task('09:00', 'America/Chicago'), '2026-03-07T15:00:00Z', '2026-03-08T14:00:00Z'],
  // Spring forward: 02:30 doesn't exist on 2026-03-08 → runs at 03:00 CDT, when the clocks jump.
  ['Chicago 02:30 before the gap day', task('02:30', 'America/Chicago'), '2026-03-07T00:00:00Z', '2026-03-07T08:30:00Z'],
  ['Chicago 02:30 in the gap → 03:00', task('02:30', 'America/Chicago'), '2026-03-07T08:30:00Z', '2026-03-08T08:00:00Z'],
  ['Chicago 02:30 the day after the gap', task('02:30', 'America/Chicago'), '2026-03-08T08:00:00Z', '2026-03-09T07:30:00Z'],
  // Fall back: 01:30 happens twice on 2026-11-01 → runs once, at the first (CDT).
  ['Chicago 01:30 twice → first', task('01:30', 'America/Chicago'), '2026-11-01T00:00:00Z', '2026-11-01T06:30:00Z'],
  ['Chicago 01:30, not again an hour later', task('01:30', 'America/Chicago'), '2026-11-01T06:30:00Z', '2026-11-02T07:30:00Z'],
  // London (GMT → BST 2026-03-29 01:00; BST → GMT 2026-10-25 02:00).
  ['London 01:30 the day before the gap', task('01:30', 'Europe/London'), '2026-03-28T00:00:00Z', '2026-03-28T01:30:00Z'],
  ['London 01:30 in the gap → 02:00 BST', task('01:30', 'Europe/London'), '2026-03-28T01:30:00Z', '2026-03-29T01:00:00Z'],
  ['London 01:30 twice → first', task('01:30', 'Europe/London'), '2026-10-24T12:00:00Z', '2026-10-25T00:30:00Z'],
  ['London 01:30, not again an hour later', task('01:30', 'Europe/London'), '2026-10-25T00:30:00Z', '2026-10-26T01:30:00Z'],
  // Kolkata (+05:30, no DST): the local day starts at 18:30 UTC the evening before.
  ['Kolkata midnight', task('00:00', 'Asia/Kolkata'), '2026-11-25T00:00:00Z', '2026-11-25T18:30:00Z'],
  // Week boundary in the zone: Monday 00:15 in Kolkata is still Sunday in UTC.
  ['Kolkata Monday 00:15 = Sunday UTC', task('00:15', 'Asia/Kolkata', ['mon']), '2026-11-29T18:00:00Z', '2026-11-29T18:45:00Z'],
  ['Kolkata Monday 00:15, next week', task('00:15', 'Asia/Kolkata', ['mon']), '2026-11-29T18:45:00Z', '2026-12-06T18:45:00Z'],
]

type DueCase = [label: string, t: ReturnType<typeof task>, at: string, due: string]

const DUE: DueCase[] = [
  ['UTC exactly at the run', task('09:00', 'UTC'), '2026-11-25T09:00:00Z', '2026-11-25T09:00:00Z'],
  ['UTC a minute before → yesterday', task('09:00', 'UTC'), '2026-11-25T08:59:00Z', '2026-11-24T09:00:00Z'],
  ['UTC Monday only, from Wednesday', task('09:00', 'UTC', ['mon']), '2026-11-25T12:00:00Z', '2026-11-23T09:00:00Z'],
  ['Chicago 09:00 just before the first CDT run', task('09:00', 'America/Chicago'), '2026-03-08T13:59:00Z', '2026-03-07T15:00:00Z'],
  ['Chicago 09:00 at the first CDT run', task('09:00', 'America/Chicago'), '2026-03-08T14:00:00Z', '2026-03-08T14:00:00Z'],
  ['Chicago 02:30 in the gap, due at the jump', task('02:30', 'America/Chicago'), '2026-03-08T08:30:00Z', '2026-03-08T08:00:00Z'],
  ['Chicago 01:30 twice: the repeat is not a new run', task('01:30', 'America/Chicago'), '2026-11-01T07:45:00Z', '2026-11-01T06:30:00Z'],
  ['London 01:30 twice: the repeat is not a new run', task('01:30', 'Europe/London'), '2026-10-25T01:45:00Z', '2026-10-25T00:30:00Z'],
  ['Kolkata Monday 00:15 seen from Sunday UTC', task('00:15', 'Asia/Kolkata', ['mon']), '2026-11-29T20:00:00Z', '2026-11-29T18:45:00Z'],
]

// The process's own zone must not matter (WSL often runs in UTC).
describe.each(['UTC', 'Pacific/Auckland', 'America/Los_Angeles'])('schedule times with TZ=%s', (tz) => {
  const saved = process.env.TZ
  beforeAll(() => {
    process.env.TZ = tz
  })
  afterAll(() => {
    if (saved === undefined) delete process.env.TZ
    else process.env.TZ = saved
  })

  it('the process zone really changed', () => {
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(tz)
  })

  it.each(NEXT)('nextRunAfter: %s', (_label, t, after, next) => {
    expect(iso(nextRunAfter(t, ms(after)))).toBe(next)
  })

  it.each(DUE)('latestDueAtOrBefore: %s', (_label, t, at, due) => {
    expect(iso(latestDueAtOrBefore(t, ms(at)))).toBe(due)
  })

  it('walking a year of daily runs gives exactly one run per local day, always at the set time or the jump', () => {
    for (const zone of ['America/Chicago', 'Europe/London', 'Asia/Kolkata', 'UTC']) {
      const t = task('01:30', zone)
      const fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: zone,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      })
      let at = ms('2026-01-01T00:00:00Z')
      const days = new Set<string>()
      for (let i = 0; i < 365; i++) {
        const run = nextRunAfter(t, at)
        expect(run).toBeGreaterThan(at)
        expect(latestDueAtOrBefore(t, run)).toBe(run)
        const [date, time] = fmt.format(run).split(', ')
        expect(days.has(date), `${zone}: two runs on ${date}`).toBe(false)
        days.add(date)
        // 01:30, or 02:00 on London's spring-forward day (01:30 doesn't exist there).
        expect(['01:30', '02:00'], `${zone} ${date}`).toContain(time)
        at = run
      }
      expect(days.size).toBe(365)
    }
  })
})
