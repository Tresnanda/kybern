// Words for schedules: when one runs, where, what happens when it can't, and how a run went. The editor's summary sentence and
// the list's second line are built here, so both say the same thing in the same words.
import type { Schedule, ScheduleDraft, ScheduleRun, ScheduleTiming } from '../../../../packages/kybern-client/src/types.ts'

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const WEEKDAYS = '1,2,3,4,5'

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
const days = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' })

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

/** What the list row says under the name: a problem or a pause first, else how often (and where, when it isn't here). */
export function listLine(schedule: Schedule, machineName?: string): { text: string; tone: 'normal' | 'muted' | 'danger' } {
  if (schedule.last_run?.outcome === 'failed') return { text: schedule.last_run.thread_id ? 'Last run failed' : 'Last run didn’t start', tone: 'danger' }
  if (!schedule.enabled) return { text: 'Paused', tone: 'muted' }
  if (schedule.timing.kind === 'once' && !schedule.next_run_at) return { text: 'Done', tone: 'muted' }
  const where = schedule.machine.kind === 'fixed' ? (machineName ?? schedule.machine.name) : schedule.machine.kind === 'any' ? 'any computer' : ''
  return { text: [timingShort(schedule.timing), where].filter(Boolean).join(' · '), tone: 'normal' }
}

export interface SummaryInput {
  draft: Pick<ScheduleDraft, 'timing' | 'machine' | 'missed' | 'enabled'>
  /** The name to say for the machine ("this computer", "fedora"). */
  machine: string
  projectName?: string
  /** The next run, when known. */
  next?: string | null
  /** Not saved yet: "First run" instead of "Next run". */
  creating?: boolean
  now?: Date
}

/**
 * The editor's sentence: what will happen, where, when next, and what happens when the machine can't run it.
 * "Runs every weekday at 9:00 AM on fedora. Next run: tomorrow at 9:00 AM. If fedora is offline then, that run is skipped."
 */
export function summarySentence({ draft, machine, projectName, next, creating, now = new Date() }: SummaryInput): string {
  const timing = timingPhrase(draft.timing)
  const place = draft.machine.kind === 'any' ? 'on any computer that’s online' : `on ${machine}`
  if (!draft.enabled) return `Paused. Once resumed, it runs ${timing} ${place}.`
  const parts = [`Runs ${timing} ${place}.`]
  if (next && draft.timing.kind !== 'once') parts.push(`${creating ? 'First run' : 'Next run'}: ${whenPhrase(next, now)}.`)
  else if (!next && draft.timing.kind === 'once' && !creating) parts.push('It has run.')
  switch (draft.machine.kind) {
    case 'home':
      parts.push(draft.missed === 'skip' ? 'If this computer is off or asleep then, that run is skipped.' : 'If this computer is off or asleep then, it runs once when it’s back.')
      break
    case 'fixed':
      parts.push(`If ${machine} is offline then, that run is skipped.`)
      break
    case 'any':
      parts.push(`This computer goes first, else another online computer that has ${projectName ?? 'the project'}. If none is online, that run is skipped.`)
      break
  }
  return parts.join(' ')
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
