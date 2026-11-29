// Schedules (#297): the list the Schedules page shows, kept fresh by `schedules.changed`. A schedule lives on the
// daemon of the machine it was made on, which is the one this window talks to.
import { useEffect, useSyncExternalStore } from 'react'
import type {
  ProjectId,
  Schedule,
  ScheduleDraft,
  ScheduleRun,
  ScheduleTiming,
  SchedulesChangedNotification,
} from '../../../../packages/kybern-client/src/types.ts'
import { failure, type Failure } from '../problems/Line.tsx'
import { toastProblem } from '../problems/toast.ts'
import { getClient, useApp } from '../state.ts'
import { toast } from '../shell/toasts.tsx'
import { openThread } from '../nav/history.ts'

/** A new schedule being written, before its first save. */
export interface NewSchedule {
  prompt: string
  projectId: ProjectId | null
  /** Changes each time "New schedule" or "Schedule…" opens one, so the editor starts over. */
  nonce: number
  /** An example's name and timing (the empty page's examples). */
  name?: string
  timing?: ScheduleTiming
}

interface State {
  schedules: Record<string, Schedule>
  loaded: boolean
  error: Failure | null
  /** The home machine's time zone, for new schedules. */
  timeZone: string
  openId: string | null
  creating: NewSchedule | null
  /** The schedule whose delete is being confirmed. */
  deleting: string | null
}

let state: State = { schedules: {}, loaded: false, error: null, timeZone: '', openId: null, creating: null, deleting: null }
const listeners = new Set<() => void>()
export const scheduleState = () => state
export function setSchedules(patch: Partial<State>) {
  state = { ...state, ...patch }
  listeners.forEach((l) => l())
}
export function useSchedules<T>(selector: (s: State) => T) {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => selector(state),
  )
}

export function openSchedule(id: string | null) {
  setSchedules({ openId: id, creating: null })
}

/** "New schedule", or "Schedule…" on a task with its text as the prompt. */
export function newSchedule(prompt = '', projectId: ProjectId | null = null, example?: { name: string; timing: ScheduleTiming }) {
  setSchedules({ openId: null, creating: { prompt, projectId, nonce: Date.now(), ...example } })
}

function put(schedule: Schedule) {
  setSchedules({ schedules: { ...state.schedules, [schedule.id]: schedule } })
}

/** Newest first by creation, as the list shows them. */
export function sortedSchedules(map: Record<string, Schedule>): Schedule[] {
  return Object.values(map).sort((a, b) => b.created_at.localeCompare(a.created_at))
}

let generation = 0
export async function refreshSchedules() {
  const client = getClient()
  if (!client) return
  const token = ++generation
  try {
    const result = await client.call('schedules.list', {})
    if (token !== generation) return
    setSchedules({ schedules: Object.fromEntries(result.schedules.map((s) => [s.id, s])), timeZone: result.time_zone, loaded: true, error: null })
  } catch (error) {
    if (token === generation) setSchedules({ loaded: true, error: failure('load the schedules', error) })
  }
}

/** Mounted with the Schedules page: the list and every change to it. */
export function useSchedulesFeed() {
  const status = useApp((s) => s.status)
  useEffect(() => {
    const client = getClient()
    if (!client) return
    const off = client.onNotification('schedules.changed', (value) => {
      const event = value as SchedulesChangedNotification
      if (event.deleted_id) {
        const schedules = { ...state.schedules }
        delete schedules[event.deleted_id]
        setSchedules({ schedules, openId: state.openId === event.deleted_id ? null : state.openId })
      }
      if (event.schedule) put(event.schedule)
    })
    void refreshSchedules()
    return () => {
      off()
      generation++
    }
  }, [status])
}

function client() {
  const c = getClient()
  if (!c) throw new Error('Reconnect and try again.')
  return c
}

export async function createSchedule(draft: ScheduleDraft): Promise<Schedule> {
  const schedule = await client().call('schedules.create', draft)
  put(schedule)
  setSchedules({ openId: schedule.id, creating: null })
  return schedule
}

export async function saveSchedule(id: string, draft: ScheduleDraft): Promise<Schedule> {
  const schedule = await client().call('schedules.update', { id, draft })
  put(schedule)
  return schedule
}

export async function setScheduleEnabled(schedule: Schedule, enabled: boolean) {
  try {
    put(await client().call('schedules.set_enabled', { id: schedule.id, enabled }))
  } catch (error) {
    toastProblem(error, { action: enabled ? 'resume the schedule' : 'pause the schedule' })
  }
}

export async function runScheduleNow(schedule: Schedule): Promise<ScheduleRun | null> {
  try {
    const run = await client().call('schedules.run', { id: schedule.id })
    if (run.outcome === 'started' && run.thread_id) {
      const threadId = run.thread_id
      toast(`${schedule.name} started`, { action: { label: 'Open', onClick: () => openThread(threadId, run.machine_id || undefined) } })
    } else {
      toast(run.reason ?? 'The run didn’t start')
    }
    return run
  } catch (error) {
    toastProblem(error, { action: 'run the schedule' })
    return null
  }
}

/** A copy, paused, so it never runs twice by accident. */
export async function duplicateSchedule(schedule: Schedule) {
  const { id: _id, next_run_at: _next, thread_id: _thread, thread_machine_id: _machine, last_run: _last, created_at: _created, updated_at: _updated, ...draft } = schedule
  try {
    await createSchedule({ ...draft, name: `${schedule.name} copy`, enabled: false })
    toast('Copy created, paused')
  } catch (error) {
    toastProblem(error, { action: 'duplicate the schedule' })
  }
}

export async function deleteSchedule(id: string) {
  const name = state.schedules[id]?.name ?? 'Schedule'
  try {
    await client().call('schedules.delete', { id })
    const schedules = { ...state.schedules }
    delete schedules[id]
    setSchedules({ schedules, openId: state.openId === id ? null : state.openId })
    toast(`${name} deleted`)
  } catch (error) {
    toastProblem(error, { action: 'delete the schedule' })
  }
}

export async function loadRuns(id: string): Promise<ScheduleRun[]> {
  const result = await client().call('schedules.get', { id, run_limit: 50 })
  put(result.schedule)
  return result.runs
}
