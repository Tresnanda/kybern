// Words for schedules: when one runs, when it runs next, and how a run went.
import type { Schedule, ScheduleRun, ScheduleTiming } from '../../../../packages/kybern-client/src/types.ts'

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

function sameDay(a: Date, b: Date) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const weekdayFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })
const dateFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
const fullFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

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

export function fullWhen(iso: string): string {
  return fullFormat.format(new Date(iso))
}

/** "Every day at 09:00", "Mon, Wed, Fri at 18:00", "Every 4 hours", "Cron 30 9 * * 1-5". */
export function timingLabel(timing: ScheduleTiming): string {
  switch (timing.kind) {
    case 'once':
      return `Once, ${fullWhen(timing.at)}`
    case 'every_hours':
      return timing.hours === 1 ? 'Every hour' : `Every ${timing.hours} hours`
    case 'daily':
      return `Every day at ${timing.time}`
    case 'weekly': {
      const days = [...timing.days].sort()
      if (days.join() === '1,2,3,4,5') return `Weekdays at ${timing.time}`
      if (days.length === 1) return `${DAY_NAMES[days[0]!]}s at ${timing.time}`
      return `${days.map((d) => DAY_SHORT[d]).join(', ')} at ${timing.time}`
    }
    case 'cron':
      return `Cron ${timing.expr}`
  }
}

/** What the list row says under the name. */
export function nextLabel(schedule: Schedule, now = new Date()): string {
  if (!schedule.enabled) return 'Paused'
  if (!schedule.next_run_at) return schedule.timing.kind === 'once' ? 'Done' : 'No next run'
  return `Next ${whenLabel(schedule.next_run_at, now)}`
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
      return 'Didn’t start'
  }
}
