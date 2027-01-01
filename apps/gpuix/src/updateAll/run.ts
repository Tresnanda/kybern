// The run behind "Update all", as a pure reducer: `advance` looks at what the machines say now and answers with the next state and
// the requests to send. The order is T3 Code's (`updateEverything.logic.ts`, MIT): every machine at the same time, its agents
// before its Kybern (a restart would cut an agent's updater short), and this app last, after a countdown with Later.
//
// Kybern's daemons wait for running threads on their own, for as long as that takes. So a machine that only waits for its threads
// does not hold this app back: the run is saved, and the relaunched app goes on with it.
import type { HarnessUpdate, ProviderKind } from '../../../../packages/kybern-client/src/types.ts'
import { compareVersions, type UpdateRow } from '../../../../packages/kybern-client/src/updateRun.ts'
import { agentName, count, joinNames, UPDATE_THERE, plainRefusal, type Scope, type UpdatePlan } from './plan.ts'

/** `sent` until the machine took the request and its state was read again: only then does its state answer for this request. */
type Asked = 'no' | 'sent' | 'yes'
export interface RunMachine {
  id: string
  name: string
  hosted: boolean
  /** Agents still to update. */
  agents: ProviderKind[]
  /** The Kybern version still to reach, or `null`. Never set for this computer: its Kybern is `Run.app`. */
  kybern: string | null
  stage: 'agents' | 'kybern' | 'done' | 'failed' | 'skipped'
  asked: Asked
  askedAt: number
  /** Why it failed or was skipped, as a sentence. */
  note: string | null
  /** The technical text of a failure, for Copy; never shown by itself. */
  detail?: string
  /** Agents that did not update although the rest went on. */
  missed: ProviderKind[]
  offlineSince: number | null
  /** It failed only because it went away: it picks up where it was when it is back. */
  away: 'agents' | 'kybern' | null
}
export interface RunApp {
  version: string
  /** `ready`: downloaded and verified, waiting for its turn. */
  phase: 'download' | 'ready' | 'countdown' | 'installing' | 'failed'
  restartAt: number | null
  note: string | null
}
export interface Run {
  scope: Scope
  startedAt: number
  machines: RunMachine[]
  /** This app's own update, last. `null` when there is none, or someone chose Later. */
  app: RunApp | null
  /** The app restarted into its new version in this run. */
  appUpdated?: boolean
  /** Someone chose Later: this computer is not up to date when the run ends. */
  appPostponed?: boolean
}

/** What is known of one machine now. */
export interface Seen {
  online: boolean
  version: string | null
  records: readonly HarnessUpdate[] | null
  /** Its Kybern update, as `updateRun.ts` reads it from the network. */
  kybern?: UpdateRow
  /** Its own words about a failed Kybern update. */
  failure?: string
}
export interface World {
  seen: (id: string) => Seen
  /** Nothing on this computer would be interrupted by a restart. */
  idle: boolean
  now: number
}
export type Command =
  | { type: 'agents'; id: string; kinds: ProviderKind[] }
  | { type: 'kybern'; id: string }
  | { type: 'download' }
  | { type: 'install' }

export const COUNTDOWN_MS = 5000
/** A machine that went away while it was updating its agents. */
export const AWAY_MS = 60_000
/** One that restarts into its new Kybern: a desktop app's installer takes minutes on a slow machine. */
export const RESTART_MS = 10 * 60_000
/** A Kybern too old to say that it cannot update answers with nothing. */
export const SILENT_MS = 45_000
/** Runs older than this are not picked up after a relaunch. */
export const KEEP_MS = 60 * 60_000

export function startRun(plan: UpdatePlan, scope: Scope, now: number): Run {
  const app = plan.machines.find((machine) => machine.hosted && machine.kybern)
  return {
    scope, startedAt: now,
    machines: plan.machines.filter((machine) => machine.agents.length || !machine.hosted).map((machine) => {
      const kybern = machine.hosted ? null : machine.kybern
      return { id: machine.id, name: machine.name, hosted: machine.hosted, agents: machine.agents.map((agent) => agent.kind), kybern, stage: machine.agents.length ? 'agents' : 'kybern', asked: 'no', askedAt: now, note: null, missed: [], offlineSince: null, away: null }
    }),
    app: app ? { version: app.kybern!, phase: 'download', restartAt: null, note: null } : null,
  }
}

export const isActive = (machine: RunMachine) => machine.stage === 'agents' || machine.stage === 'kybern'
const isBusy = (record: HarnessUpdate | undefined) => record?.status === 'waiting' || record?.status === 'updating'
const reached = (version: string | null, target: string) => version !== null && (compareVersions(version, target) ?? -1) >= 0
const recordOf = (seen: Seen, kind: ProviderKind) => seen.records?.find((record) => record.kind === kind)
const missedNote = (kinds: readonly ProviderKind[]) => `${joinNames(kinds.map(agentName))} didn’t install.`

const settle = (machine: RunMachine, stage: 'done' | 'failed' | 'skipped', note: string | null = null): RunMachine =>
  ({ ...machine, stage: stage === 'done' && machine.missed.length ? 'failed' : stage, note: stage === 'done' && machine.missed.length ? missedNote(machine.missed) : note, offlineSince: null, away: null })

/** The machine's Kybern is on its version (or as new as its own feed goes). */
const kybernDone = (machine: RunMachine): RunMachine => settle({ ...machine, kybern: null }, 'done')

function step(machine: RunMachine, seen: Seen, now: number): RunMachine {
  if (machine.stage === 'failed' && machine.away && seen.online) return { ...machine, stage: machine.away, away: null, note: null, offlineSince: null }
  if (!isActive(machine)) return machine
  if (!seen.online) {
    const since = machine.offlineSince ?? now
    const restarting = machine.stage === 'kybern' && machine.asked !== 'no'
    if (now - since < (restarting ? RESTART_MS : AWAY_MS)) return since === machine.offlineSince ? machine : { ...machine, offlineSince: since }
    return { ...machine, stage: 'failed', away: machine.stage as 'agents' | 'kybern', offlineSince: since, note: restarting ? 'It didn’t come back after the restart. Check it there.' : 'It went offline. It goes on when it’s back.' }
  }
  const here = machine.offlineSince === null ? machine : { ...machine, offlineSince: null }
  if (here.stage === 'agents') {
    if (here.asked !== 'yes' || !seen.records || here.agents.some((kind) => isBusy(recordOf(seen, kind)))) return here
    const missed = here.agents.filter((kind) => { const status = recordOf(seen, kind)?.status; return status !== 'updated' && status !== 'current' })
    const detail = missed.map((kind) => recordOf(seen, kind)?.message).filter(Boolean).join('\n')
    const next = { ...here, agents: [], missed, ...(detail ? { detail } : {}) }
    return next.kybern ? step({ ...next, stage: 'kybern', asked: 'no' }, seen, now) : settle(next, 'done')
  }
  if (!here.kybern || reached(seen.version, here.kybern)) return kybernDone(here)
  if (here.asked !== 'yes') return here
  switch (seen.kybern?.phase) {
    case 'updated': return kybernDone(here)
    case 'failed': return settle({ ...here, ...(seen.failure ? { detail: seen.failure } : {}) }, 'failed', 'Kybern didn’t install.')
    // Its own track has nothing newer, or it cannot replace itself.
    case 'skipped': return seen.kybern.text.startsWith('Already on') ? kybernDone(here) : settle(here, 'skipped', plainRefusal(seen.kybern.text))
    case undefined:
    case 'legacy':
    case 'checking': return now - here.askedAt > SILENT_MS ? settle(here, 'skipped', UPDATE_THERE) : here
    default: return here
  }
}

/** It waits for its own threads: nothing of it depends on this app for now. */
function waitsForThreads(machine: RunMachine, seen: Seen): boolean {
  if (machine.asked !== 'yes') return false
  if (machine.stage === 'kybern') return seen.kybern?.phase === 'waiting' || seen.kybern?.phase === 'restarting'
  const busy = machine.agents.map((kind) => recordOf(seen, kind)).filter(isBusy)
  return busy.length > 0 && busy.every((record) => record?.status === 'waiting')
}
/** Work on this machine still needs this app, or would be cut short by its restart. */
const holdsApp = (machine: RunMachine, seen: Seen) => isActive(machine) && (machine.hosted || (machine.offlineSince === null && !waitsForThreads(machine, seen)))

/** One look at every machine. Requests are returned once: the state they leave behind says they were sent. */
export function advance(run: Run, world: World): { run: Run; commands: Command[] } {
  const commands: Command[] = []
  const machines = run.machines.map((before) => {
    const machine = step(before, world.seen(before.id), world.now)
    if (!isActive(machine) || machine.asked !== 'no' || machine.offlineSince !== null) return machine
    commands.push(machine.stage === 'agents' ? { type: 'agents', id: machine.id, kinds: machine.agents } : { type: 'kybern', id: machine.id })
    return { ...machine, asked: 'sent' as const, askedAt: world.now }
  })
  let app = run.app
  if (app?.phase === 'ready' && world.idle && !machines.some((machine) => holdsApp(machine, world.seen(machine.id)))) app = { ...app, phase: 'countdown', restartAt: world.now + COUNTDOWN_MS }
  else if (app?.phase === 'countdown') {
    // Work started meanwhile: wait for it, as before.
    if (!world.idle) app = { ...app, phase: 'ready', restartAt: null }
    else if (world.now >= app.restartAt!) { app = { ...app, phase: 'installing', restartAt: null }; commands.push({ type: 'install' }) }
  }
  const same = app === run.app && machines.every((machine, i) => machine === run.machines[i])
  return { run: same ? run : { ...run, machines, app }, commands }
}

const change = (run: Run, id: string, next: (machine: RunMachine) => RunMachine): Run => ({ ...run, machines: run.machines.map((machine) => (machine.id === id ? next(machine) : machine)) })

/** The machine took the request, and what it said since was read. */
export const requestTaken = (run: Run, id: string, now: number): Run => change(run, id, (machine) => (machine.asked === 'sent' ? { ...machine, asked: 'yes', askedAt: now } : machine))

/** The request did not get through. A machine that dropped offline asks again when it is back; one without the method is skipped. */
export function requestRefused(run: Run, id: string, why: { kind: 'offline' | 'too_old' | 'failed'; note: string }): Run {
  return change(run, id, (machine) => {
    if (!isActive(machine) || machine.asked !== 'sent') return machine
    if (why.kind === 'offline') return { ...machine, asked: 'no' }
    const agents = machine.stage === 'agents'
    // Its Kybern can still update, and then knows how to update agents.
    if (agents && machine.kybern) return { ...machine, stage: 'kybern', asked: 'no', ...(why.kind === 'too_old' ? { agents: [] } : { missed: machine.agents, agents: [] }) }
    return settle(machine, why.kind === 'too_old' ? 'skipped' : 'failed', why.note)
  })
}

export const appDownloaded = (run: Run): Run => (run.app?.phase === 'download' ? { ...run, app: { ...run.app, phase: 'ready' } } : run)
export const appFailed = (run: Run, note: string): Run => (run.app ? { ...run, app: { ...run.app, phase: 'failed', restartAt: null, note } } : run)
/** Later: the rest of the run goes on, and this app keeps its own Restart in the card. */
export const postponeApp = (run: Run): Run => ({ ...run, app: null, appPostponed: true })

/** Try the failed machine `id` again, or every failed one: only what did not work. */
export function retryRun(run: Run, now: number, id?: string): Run {
  const machines = run.machines.map((machine): RunMachine => {
    if (machine.stage !== 'failed' || (id !== undefined && machine.id !== id)) return machine
    const agents = [...new Set([...machine.agents, ...machine.missed])]
    return { ...machine, agents, missed: [], stage: agents.length ? 'agents' : 'kybern', asked: 'no', askedAt: now, note: null, detail: undefined, offlineSince: null, away: null }
  })
  const app = run.app?.phase === 'failed' && (id === undefined || id === APP) ? { ...run.app, phase: 'download' as const, note: null } : run.app
  return { ...run, machines, app }
}
/** The app's own step, where a machine is named. */
export const APP = 'app'

/** Nothing is left to do: what is not done has failed or was skipped. */
export const isSettled = (run: Run) => !run.machines.some(isActive) && (run.app === null || run.app.phase === 'failed')
export const failures = (run: Run) => run.machines.filter((machine) => machine.stage === 'failed')
/** A settled run with nothing to retry ends by itself. */
export const isOver = (run: Run) => isSettled(run) && failures(run).length === 0 && run.app === null

// ---- what the card and the rail say ----

/** `waiting`: for threads someone runs, for as long as they take; nothing is moving, so nothing spins. */
export interface StepView { text: string; busy: boolean; failed: boolean; percent?: number; waiting?: boolean }

export function machineView(machine: RunMachine, seen: Seen): StepView {
  const busy = (text: string, percent?: number): StepView => ({ text, busy: true, failed: false, ...(percent === undefined ? {} : { percent }) })
  if (machine.stage === 'done') return { text: 'Updated', busy: false, failed: false }
  if (machine.stage === 'failed' || machine.stage === 'skipped') return { text: machine.note ?? 'It didn’t update.', busy: false, failed: machine.stage === 'failed' }
  if (!seen.online) return busy(machine.stage === 'kybern' && machine.asked !== 'no' ? 'Restarting…' : 'Offline')
  if (machine.stage === 'kybern') {
    const row = seen.kybern
    if (machine.asked !== 'yes' || !row || row.phase === 'updated' || row.phase === 'failed') return busy('Updating Kybern…')
    if (row.phase === 'waiting') return { ...busy(row.text), waiting: true }
    if (row.phase === 'restarting') return busy('Restarting…')
    return busy('Updating Kybern…', row.phase === 'downloading' ? row.progress : undefined)
  }
  const records = machine.agents.map((kind) => recordOf(seen, kind)).filter((record) => record !== undefined)
  const updating = records.find((record) => record.status === 'updating')
  if (updating) return busy(`Updating ${agentName(updating.kind)}…`)
  return machine.asked === 'yes' && records.some((record) => record.status === 'waiting') ? { ...busy('Waiting for running work'), waiting: true } : busy('Updating agents…')
}

const secondsLeft = (app: RunApp, now: number) => Math.max(0, Math.ceil((app.restartAt! - now) / 1000))

/** This app's line: `progress` is its download, 0…1. */
export function appView(run: Run, idle: boolean, progress: number | null, now: number): StepView | null {
  const app = run.app
  if (!app) return null
  const busy = (text: string, percent?: number): StepView => ({ text, busy: true, failed: false, ...(percent === undefined ? {} : { percent }) })
  switch (app.phase) {
    case 'download': return busy('Downloading…', progress === null ? undefined : Math.round(progress * 100))
    case 'ready': return { ...busy(run.machines.some(isActive) || idle ? 'Restarts last' : 'Waiting for running work'), waiting: true }
    case 'countdown': return busy(`Restarts in ${secondsLeft(app, now)}s`)
    case 'installing': return busy('Restarting…')
    case 'failed': return { text: app.note ?? 'Kybern didn’t update.', busy: false, failed: true }
  }
}

/** Machines done, of all in the run. This computer counts once: its agents and its app. */
function progressOf(run: Run): { done: number; total: number } {
  const key = (machine: RunMachine) => (machine.hosted ? APP : machine.id)
  const all = new Set(run.machines.map(key)), open = new Set(run.machines.filter((machine) => machine.stage !== 'done').map(key))
  if (run.app || run.appUpdated || run.appPostponed) all.add(APP)
  if (run.app || run.appPostponed) open.add(APP)
  return { done: all.size - open.size, total: all.size }
}

/** The one line for the whole run: the rail button's name, and the card's header. */
export function runLabel(run: Run, now: number): { text: string; done: number; total: number; seconds: number | null; failed: boolean } {
  const { done, total } = progressOf(run)
  const base = { done, total, seconds: run.app?.phase === 'countdown' ? secondsLeft(run.app, now) : null }
  if (base.seconds !== null) return { ...base, text: `Kybern restarts in ${base.seconds}s`, failed: false }
  const failed = [...failures(run).map((machine) => machine.name), ...(run.app?.phase === 'failed' ? ['Kybern'] : [])]
  if (isSettled(run) && failed.length) return { ...base, text: failed.length === 1 ? `${failed[0]} didn’t update` : `${count(failed.length, 'machine')} didn’t update`, failed: true }
  return { ...base, text: `${done} of ${total} updated`, failed: false }
}

/** The toast at the end. `null`: nothing worth saying (every row was dismissed). */
export function runResult(run: Run): { title: string; description?: string; detail?: string; failed: boolean } | null {
  const { done } = progressOf(run)
  const skipped = run.machines.filter((machine) => machine.stage === 'skipped')
  const failed = failures(run)
  const named = [...failed, ...skipped]
  // The title names a single failure already.
  const description = named.length === 1 && failed.length ? failed[0]!.note ?? '' : named.map((machine) => `${machine.name}: ${machine.note}`).join('\n')
  const detail = failed.flatMap((machine) => (machine.detail ? [`${machine.name}: ${machine.detail}`] : [])).join('\n')
  if (failed.length) return { ...(detail ? { detail } : {}), title: failed.length === 1 ? `${failed[0]!.name} didn’t update` : `${count(failed.length, 'machine')} didn’t update`, description, failed: true }
  if (!done && !skipped.length) return null
  return { title: done ? `Updated ${count(done, 'machine')}` : 'Nothing was updated', failed: false, ...(description ? { description } : {}) }
}

// ---- across a relaunch ----

export const saveRun = (run: Run | null): string => JSON.stringify({ version: 1, run })

/** The run this app restarted in the middle of, looked at by the app that came back as `version`. */
export function restoreRun(saved: string | null, version: string | null, now: number): Run | null {
  let run: Run
  try {
    const value = JSON.parse(saved ?? 'null')
    if (value?.version !== 1 || !value.run || !Array.isArray(value.run.machines) || !Number.isFinite(value.run.startedAt)) return null
    run = value.run
  } catch { return null }
  if (now - run.startedAt > KEEP_MS) return null
  const app = run.app
  const arrived = app !== null && reached(version, app.version)
  return {
    ...run,
    ...(arrived ? { appUpdated: true } : {}),
    // A request that was on its way may not have arrived: its machine is asked again, which it takes as the same request.
    machines: run.machines.map((machine) => (isActive(machine) ? { ...machine, asked: machine.asked === 'yes' ? 'yes' : 'no', askedAt: now, offlineSince: null } : machine)),
    app: !app || arrived ? null
      : app.phase === 'installing' ? { ...app, phase: 'failed', restartAt: null, note: 'The new version didn’t start.' }
      : app.phase === 'failed' ? app
      // Quit before its turn: the download has to run again.
      : { ...app, phase: 'download', restartAt: null },
  }
}
