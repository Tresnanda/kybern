// Words for schedules (shared by the desktop and the phone): when one runs, where, what happens when it can't, and how a run went. The editor's summary card and
// the list's second line are built here, so both say the same thing in the same words.
import type { Schedule, ScheduleDraft, ScheduleRun, ScheduleTiming } from './types.ts'

export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
export const WEEKDAYS = '1,2,3,4,5'

function sameDay(a: Date, b: Date) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const weekdayFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })
const dateFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
const fullFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
const longDateFormat = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' })
const shortDateFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
const weekdayLong = new Intl.DateTimeFormat(undefined, { weekday: 'long' })
// Hermes (the phone's JavaScript engine) has no Intl.ListFormat, so the English list is joined by hand.
const days = {
  format: (items: string[]) =>
    items.length < 3 ? items.join(' and ') : `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`,
}

/** "Today 09:00", "Tomorrow 09:00", "Fri 09:00" within a week, else "Dec 4, 09:00". */
export function whenLabel(iso: string, now = new Date()): string {
  const at = new Date(iso)
  const tomorrow = new Date(now)
  tomorrow.setDate(now.getDate() + 1)
  if (sameDay(at, now)) return `Today ${timeFormat.format(at)}`
  if (sameDay(at, tomorrow)) return `Tomorrow ${timeFormat.format(at)}`
  const days = (at.getTime() - now.getTime()) / 86_400_000
  if (days > 0 && days < 6) return weekdayFormat.format(at)
  return dateFormat.format(at)
}

/** The same instant inside a sentence: "today at 9:00 AM", "tomorrow at 9:00 AM", "Friday at 5:00 PM", "Thursday, December 3 at 10:00 AM". */
export function whenPhrase(iso: string, now = new Date()): string {
  const at = new Date(iso)
  const tomorrow = new Date(now)
  tomorrow.setDate(now.getDate() + 1)
  const time = timeFormat.format(at)
  if (sameDay(at, now)) return `today at ${time}`
  if (sameDay(at, tomorrow)) return `tomorrow at ${time}`
  const ahead = (at.getTime() - now.getTime()) / 86_400_000
  if (ahead > 0 && ahead < 6) return `${weekdayLong.format(at)} at ${time}`
  return `${longDateFormat.format(at)} at ${time}`
}

export function fullWhen(iso: string): string {
  return fullFormat.format(new Date(iso))
}

/** "09:00" → "9:00 AM" (or "09:00" where the locale uses a 24-hour clock). */
export function clockLabel(time: string): string {
  const [hour, minute] = time.split(':').map(Number)
  const at = new Date(2000, 0, 1, hour ?? 0, minute ?? 0)
  return timeFormat.format(at)
}

/** The choices the When menu offers; `days` and `weekdays` are both `weekly` timings. */
export type Preset = 'daily' | 'weekdays' | 'days' | 'every_hours' | 'once' | 'cron'

export const PRESETS: { value: Exclude<Preset, 'cron'>; label: string }[] = [
  { value: 'daily', label: 'Every day' },
  { value: 'weekdays', label: 'Every weekday' },
  { value: 'days', label: 'Certain days of the week' },
  { value: 'every_hours', label: 'Every hour' },
  { value: 'once', label: 'Once' },
]

export function presetOf(timing: ScheduleTiming): Preset {
  if (timing.kind === 'weekly') return [...timing.days].sort().join() === WEEKDAYS ? 'weekdays' : 'days'
  return timing.kind
}

/** "every weekday at 9:00 AM", "every Monday and Friday at 6:00 PM", "every 4 hours", "once on Thursday, December 3 at 10:00 AM". */
export function timingPhrase(timing: ScheduleTiming): string {
  switch (timing.kind) {
    case 'once': {
      const at = new Date(timing.at)
      return `once on ${longDateFormat.format(at)} at ${timeFormat.format(at)}`
    }
    case 'every_hours':
      return timing.hours === 1 ? 'every hour' : `every ${timing.hours} hours`
    case 'daily':
      return `every day at ${clockLabel(timing.time)}`
    case 'weekly': {
      const sorted = [...new Set(timing.days)].sort()
      const at = clockLabel(timing.time)
      if (sorted.length === 7) return `every day at ${at}`
      if (sorted.join() === WEEKDAYS) return `every weekday at ${at}`
      if (sorted.join() === '0,6') return `every weekend at ${at}`
      if (sorted.length === 0) return `on no days yet`
      return `every ${days.format(sorted.map((d) => DAY_NAMES[d]!))} at ${at}`
    }
    case 'cron':
      return `on the cron line “${timing.expr.trim()}”`
  }
}

/** The list's second line: how often, short. "Weekdays at 9:00 AM", "Every 4 hours", "Once, Thu, Dec 3". */
export function timingShort(timing: ScheduleTiming): string {
  switch (timing.kind) {
    case 'once':
      return `Once, ${shortDateFormat.format(new Date(timing.at))}`
    case 'every_hours':
      return timing.hours === 1 ? 'Every hour' : `Every ${timing.hours} hours`
    case 'daily':
      return `Every day at ${clockLabel(timing.time)}`
    case 'weekly': {
      const sorted = [...new Set(timing.days)].sort()
      const at = clockLabel(timing.time)
      if (sorted.length === 7) return `Every day at ${at}`
      if (sorted.join() === WEEKDAYS) return `Weekdays at ${at}`
      if (sorted.length === 1) return `${DAY_NAMES[sorted[0]!]}s at ${at}`
      return `${sorted.map((d) => DAY_NAMES[d]!.slice(0, 3)).join(', ')} at ${at}`
    }
    case 'cron':
      return 'Custom timing'
  }
}

/**
 * What the list row says under the name: a problem or a pause first, else how often, the project, and the machine when it isn't
 * this computer ("Weekdays at 9:00 AM · acme-web · fedora"). Past `max` characters the project name is cut at a word so the
 * machine stays; when not even its first word fits beside the machine, the machine goes and the line is cut instead.
 */
export function listLine(schedule: Schedule, names: { machine?: string; project?: string; away?: string } = {}, max = Infinity): { text: string; tone: 'normal' | 'muted' | 'danger' } {
  // Kept on a machine that is away: its last known copy, which can't be changed or run now.
  if (names.away) return { text: fitWords(`${names.away} is offline`, max), tone: 'muted' }
  if (schedule.last_run?.outcome === 'failed') return { text: schedule.last_run.thread_id ? 'Last run failed' : 'Last run didn’t start', tone: 'danger' }
  if (!schedule.enabled) return { text: 'Paused', tone: 'muted' }
  if (schedule.timing.kind === 'once' && !schedule.next_run_at) return { text: 'Done', tone: 'muted' }
  const where = schedule.machine.kind === 'fixed' ? (names.machine ?? schedule.machine.name) : schedule.machine.kind === 'any' ? 'any computer' : ''
  const line = (project?: string) => [timingShort(schedule.timing), project, where].filter(Boolean).join(' · ')
  const full = line(names.project)
  if (full.length <= max || !names.project || !where) return { text: fitWords(full, max), tone: 'normal' }
  // The project's first word and the machine both fit: cut the project. Else the project matters more than the machine.
  const room = max - line().length - 3
  if (room > names.project.split(/[ -]/)[0]!.length) return { text: line(fitWords(names.project, room)), tone: 'normal' }
  return { text: fitWords([timingShort(schedule.timing), names.project].join(' · '), max), tone: 'normal' }
}

/**
 * `text` cut at the last whole word that fits `max` characters, with "…": words end at spaces and at the hyphens of names like
 * "kybern-website-redesign"; a separator never ends the line.
 */
export function fitWords(text: string, max: number): string {
  if (text.length <= max) return text
  const room = text.slice(0, Math.max(1, max - 1))
  const end = Math.max(room.lastIndexOf(' '), room.lastIndexOf('-'))
  const cut = (end > 0 ? room.slice(0, end) : room).replace(/[\s·,-]+$/, '')
  return `${cut}…`
}

export interface SummaryInput {
  draft: Pick<ScheduleDraft, 'timing' | 'machine' | 'missed' | 'enabled'>
  /** The name to say for the machine ("this computer", "fedora"). */
  machine: string
  /** The machine that keeps the timer, when it isn't the one that runs it: `null` for this computer, else its name. Absent when
   * they are the same machine. */
  keeper?: string | null
  projectName?: string
  /** The next run, when known. */
  next?: string | null
  /** Not saved yet: "First run" instead of "Next run". */
  creating?: boolean
  /** Read on a phone, which is no computer: nothing "runs from this computer" or lets it sleep, and a machine is always named. */
  phone?: boolean
  now?: Date
}

export function outcomeLabel(run: ScheduleRun): string {
  const missed = run.occurrences > 1 ? ` · ${run.occurrences} missed runs` : ''
  switch (run.outcome) {
    case 'starting':
      return 'Starting…'
    case 'started':
      return (run.trigger === 'manual' ? 'Ran now' : run.trigger === 'catch_up' ? 'Ran late' : 'Ran') + missed
    case 'skipped':
      return 'Skipped' + missed
    case 'failed':
      return run.thread_id ? 'Failed' : 'Didn’t start'
  }
}

/** How long until a run: "in 5 min", "in 3 h 12 min", "in 14 h", "in 3 days"; "now" within the minute. */
export function countdown(iso: string, now = new Date()): string {
  const minutes = Math.round((new Date(iso).getTime() - now.getTime()) / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `in ${minutes} min`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  if (hours < 10) return rest ? `in ${hours} h ${rest} min` : `in ${hours} h`
  if (hours < 48) return `in ${Math.round(minutes / 60)} h`
  return `in ${Math.round(minutes / 1440)} days`
}

/** Under the day pills: what the chosen days amount to ("Every weekday", "Every day", "Mondays and Fridays"). */
export function daysCaption(days: readonly number[]): string {
  const sorted = [...new Set(days)].sort()
  if (sorted.length === 0) return 'Pick at least one day'
  if (sorted.length === 7) return 'Every day'
  if (sorted.join() === WEEKDAYS) return 'Every weekday'
  if (sorted.join() === '0,6') return 'Every weekend'
  return list(sorted.map((d) => `${DAY_NAMES[d]}s`))
}
const list = (items: string[]) => days.format(items)

/**
 * The summary card's two lines: the next run as the headline ("First run tomorrow at 9:00 AM"), and how often, where and what
 * happens when the computer can't run it as the detail. Paused and finished schedules say so in the headline.
 */
export function summaryParts({ draft, machine, keeper, projectName, next, creating, phone, now = new Date() }: SummaryInput): { headline: string; detail: string; next: string | null } {
  const timing = timingPhrase(draft.timing)
  const place = draft.machine.kind === 'any' ? 'on any computer that’s online' : `on ${machine}`
  const how = `${timing.charAt(0).toUpperCase()}${timing.slice(1)} ${place}.`
  if (!draft.enabled) return { headline: 'Paused', detail: `Once resumed, it runs ${timing} ${place}.`, next: null }
  const at = draft.timing.kind === 'daily' || draft.timing.kind === 'weekly' ? `at ${clockLabel(draft.timing.time)}` : 'then'
  // The machine that keeps the timer has to be awake when a run is due; it is named whenever it isn't the one that runs it.
  const timer = keeper === undefined ? '' : keeper === null ? `Runs from this computer: it must be awake ${at}. ` : `Runs from ${keeper}: it must be online ${at}. `
  const asleep = (name: string) => draft.missed === 'skip' ? `If ${name} is off or asleep then, that run is skipped.` : `If ${name} is off or asleep then, it runs once when it’s back.`
  const missed = timer + (draft.machine.kind === 'home'
    ? asleep('this computer')
    : draft.machine.kind === 'fixed'
      ? keeper === undefined ? `${machine} keeps the timer${phone ? '.' : ', so this computer can sleep.'} ${asleep(machine)}` : `If ${machine} is offline then, that run is skipped.`
      : phone && !keeper
        ? `The first online computer that has ${projectName ?? 'the project'} runs it.`
        : `${keeper ? `${keeper} goes first` : 'This computer goes first'}, else another online computer that has ${projectName ?? 'the project'}.`)
  if (!next) return { headline: draft.timing.kind === 'once' && !creating ? 'It has run' : 'No run coming up', detail: how, next: null }
  const headline = `${creating ? 'First run' : 'Next run'} ${whenPhrase(next, now)}`
  // The headline already says the time of day; the detail says only how often and where.
  const often = draft.timing.kind === 'daily' || draft.timing.kind === 'weekly' ? how.replace(` at ${clockLabel(draft.timing.time)}`, '') : how
  return { headline, detail: draft.timing.kind === 'once' ? missed : `${often} ${missed}`, next }
}

/** "today", "tomorrow", "Fri" within a week, else "Dec 4": the day part of a run, for a list of runs. */
function dayWord(at: Date, now: Date): string {
  const tomorrow = new Date(now)
  tomorrow.setDate(now.getDate() + 1)
  if (sameDay(at, now)) return 'today'
  if (sameDay(at, tomorrow)) return 'tomorrow'
  const ahead = (at.getTime() - now.getTime()) / 86_400_000
  if (ahead > 0 && ahead < 6) return shortWeekday.format(at)
  return monthDay.format(at)
}
const shortWeekday = new Intl.DateTimeFormat(undefined, { weekday: 'short' })
const monthDay = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })

/**
 * The next runs in one line: "Next: tomorrow, Fri, Mon at 9:00 AM" when they share a time of day, "Next: today at 2:43 PM,
 * 3:43 PM, 4:43 PM" when they share a day, else "Next: today 11:00 PM, tomorrow 3:00 AM". At most three runs.
 */
export function nextRunsLine(times: readonly string[], now = new Date()): string {
  const runs = times.slice(0, 3).map((iso) => new Date(iso))
  if (!runs.length) return ''
  const clocks = runs.map((at) => timeFormat.format(at))
  const dayWords = runs.map((at) => dayWord(at, now))
  if (clocks.every((c) => c === clocks[0])) return `Next: ${dayWords.join(', ')} at ${clocks[0]}`
  if (dayWords.every((d) => d === dayWords[0])) return `Next: ${dayWords[0]} at ${clocks.join(', ')}`
  return `Next: ${runs.map((_, i) => `${dayWords[i]} ${clocks[i]}`).join(', ')}`
}

/** A zone's offset from UTC at `at`, in minutes, read through `Intl` (Hermes has no `shortOffset`). */
function zoneOffset(zone: string, at: Date): number | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(at)
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value)
    const local = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'))
    const utc = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate(), at.getUTCHours(), at.getUTCMinutes())
    const minutes = Math.round((local - utc) / 60_000)
    return Number.isFinite(minutes) ? minutes : null
  } catch {
    return null
  }
}

/** "GMT+8", "GMT−3:30", "GMT". */
function offsetLabel(minutes: number): string {
  if (minutes === 0) return 'GMT'
  const sign = minutes > 0 ? '+' : '−'
  const abs = Math.abs(minutes)
  const rest = abs % 60
  return `GMT${sign}${Math.floor(abs / 60)}${rest ? `:${String(rest).padStart(2, '0')}` : ''}`
}

/**
 * A time zone as people say it: "Makassar time (GMT+8)", "New York time (GMT−5)", "UTC". Never the raw IANA id; an id `Intl`
 * doesn't know is shown by its city alone.
 */
export function zoneLabel(zone: string, at = new Date()): string {
  const id = zone.trim()
  if (!id) return ''
  if (/^(?:Etc\/)?(?:UTC|GMT|Zulu|UCT)$/i.test(id)) return 'UTC'
  const city = (id.split('/').pop() ?? id).replace(/_/g, ' ')
  const offset = zoneOffset(id, at)
  return offset == null ? `${city} time` : `${city} time (${offsetLabel(offset)})`
}

/** The zone this device keeps, or "" when it can't say. */
export function deviceZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? ''
  } catch {
    return ''
  }
}

/**
 * A cron line that says no more than a day-and-time timing, read as one (`30 8 * * 1-5` → weekdays at 08:30), so it can be
 * worded like the editor's own. Every other timing, and any cron line with more in it, comes back unchanged.
 */
export function plainTiming(timing: ScheduleTiming): ScheduleTiming {
  if (timing.kind !== 'cron') return timing
  const fields = timing.expr.trim().split(/\s+/)
  if (fields.length !== 5) return timing
  const [minute, hour, dom, month, dow] = fields as [string, string, string, string, string]
  if (dom !== '*' || month !== '*' || !/^\d{1,2}$/.test(minute) || !/^\d{1,2}$/.test(hour)) return timing
  const m = Number(minute)
  const h = Number(hour)
  if (m > 59 || h > 23) return timing
  const time = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
  if (dow === '*') return { kind: 'daily', time }
  const picked = new Set<number>()
  for (const part of dow.split(',')) {
    const range = /^(\d)(?:-(\d))?$/.exec(part)
    if (!range) return timing
    const from = Number(range[1])
    const to = range[2] === undefined ? from : Number(range[2])
    if (from > 7 || to > 7 || to < from) return timing
    for (let d = from; d <= to; d++) picked.add(d % 7)
  }
  return { kind: 'weekly', days: [...picked].sort((a, b) => a - b), time }
}
