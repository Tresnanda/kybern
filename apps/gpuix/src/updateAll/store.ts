// "Update all" in the app: what every machine has to update, and the one run that updates them. The rules are `plan.ts` and
// `run.ts`; this file reads the machines (each through its own connection), sends the run's requests and keeps it across the
// app's own restart. Mounted once as `UpdateAllFollower` (`App.tsx`), so a run goes on with every card and page closed.
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import { compareVersions } from '../../../../packages/kybern-client/src/updateRun.ts'
import { shortMachineName } from '../../../../packages/kybern-client/src/forkMachine.ts'
import { HARNESS_UPDATES_CHANGED_NOTIFICATION, NETWORK_FEATURES, type HarnessUpdate, type MachineId, type Settings } from '../../../../packages/kybern-client/src/types.ts'
import { localProfile } from '../environments/registry.ts'
import { harnessRecords, loadHarnessUpdates, useHarnessUpdates } from '../harnessUpdates/store.ts'
import { machineHub, machineRows, useMachines, type MachineRow } from '../machines/index.ts'
import { getNetwork, refreshNetwork, retryMachineUpdate, updateRuns, useNetwork, useNetworkState, type NetworkState } from '../machines/network.ts'
import { writeClipboardText } from '../platform/os.ts'
import { activityIdle, canCheckForUpdates, checkForAppUpdate, getAppUpdate, installAppUpdate, newestReleases, prepareAppUpdate, useAppUpdate } from '../platform/update.ts'
import { describe } from '../problems/describe.ts'
import { toastProblem } from '../problems/toast.ts'
import { latestSettings, useSettings } from '../settings/store.ts'
import { desktopVersion } from '../shell/daemon.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { load, save } from '../shell/persist.ts'
import { toast } from '../shell/toasts.tsx'
import { getClient } from '../state.ts'
import { AGENTS_TOO_OLD, behindOn, checkResult, plainRefusal, planUpdates, UPDATE_THERE, type AppRelease, type FleetMachine, type Releases, type Scope, type SkippedMachine, type UpdatePlan } from './plan.ts'
import { advance, appDownloaded, appFailed, isActive, isOver, isSettled, postponeApp, requestRefused, requestTaken, restoreRun, retryRun, runResult, saveRun, startRun, type Command, type Run, type Seen } from './run.ts'

/** What one machine said about itself, beyond what the network reports. */
interface Report { records: HarnessUpdate[] | null; agentsUnknown: boolean; track: Settings['update_track'] | null; auto: boolean }
interface State {
  reports: Readonly<Record<MachineId, Report>>
  /** Asked when the dialog opens: it says what an update waits for and what it closes. */
  activity: Readonly<Record<MachineId, { threads: number; terminals: number }>>
  releases: Releases
  run: Run | null
  /** Nothing runs on this computer. Read only while this app waits for its turn. */
  idle: boolean
  /** Ticks while a run counts or waits, so its words stay true. */
  now: number
  checking: Partial<Record<Scope, boolean>>
  dialog: Scope | null
}
let state: State = { reports: {}, activity: {}, releases: { stable: null, dev: null }, run: null, idle: true, now: Date.now(), checking: {}, dialog: null }
const listeners = new Set<() => void>()
const emit = (patch: Partial<State>) => { state = { ...state, ...patch }; for (const listener of listeners) listener() }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
export const useUpdateAll = <T,>(pick: (s: State) => T): T => useSyncExternalStore(subscribe, () => pick(state))

// ---- the machines ----

/** A machine's own connection and the network can each be a moment behind after it restarts. */
const newestOf = (a: string | null | undefined, b: string | null | undefined) => (a && b ? ((compareVersions(a, b) ?? 0) < 0 ? b : a) : a ?? b ?? null)

const EMPTY: Report = { records: null, agentsUnknown: false, track: null, auto: false }
const report = (id: MachineId, patch: Partial<Report>) => {
  emit({ reports: { ...state.reports, [id]: { ...EMPTY, ...state.reports[id], ...patch } } })
  look()
}

/** One machine's connection; throws while it is away. */
function clientOf(id: MachineId): KybernClient {
  const client = id === machineHub().localMachineId ? getClient() : null
  return client ?? machineHub().clientFor(id)
}
const isPrimary = (id: MachineId) => id === machineHub().localMachineId
/** The computer this app runs on, whichever machine the window is at. */
const isHosted = (row: MachineRow) => (activeEnvironment().local ? row.isLocal : machineHub().set.connection(row.machineId)?.record.legacyProfileId === localProfile.id)

const tooOld = (error: unknown) => describe(error, { action: 'read its updates' }).kind === 'update_needed'

async function readRecords(id: MachineId): Promise<void> {
  if (isPrimary(id)) return loadHarnessUpdates()
  try { report(id, { records: (await clientOf(id).call('harness_updates.list', {})).updates, agentsUnknown: false }) }
  catch (error) { if (tooOld(error)) report(id, { records: null, agentsUnknown: true }) }
}
const adoptSettings = (id: MachineId, settings: Settings) => report(id, { track: settings.update_track ?? null, auto: settings.auto_update_harnesses })
async function readMachine(id: MachineId): Promise<void> {
  await Promise.all([
    readRecords(id),
    isPrimary(id) ? undefined : clientOf(id).call('settings.get', {}).then((settings) => adoptSettings(id, settings), () => {}),
  ])
}
async function readActivity(id: MachineId): Promise<void> {
  try {
    const { running_threads: threads, terminals } = await clientOf(id).call('daemon.activity', {})
    emit({ activity: { ...state.activity, [id]: { threads, terminals } } })
  } catch { /* a machine that cannot say has no count */ }
}
const everyMachine = (run: (id: MachineId) => Promise<void>) => Promise.all(machineRows(machineHub()).filter((row) => !row.offline).map((row) => run(row.machineId).catch(() => {})))

function fleetOf(rows: readonly MachineRow[], network: NetworkState, primaryRecords: HarnessUpdate[], settings: Settings | null): FleetMachine[] {
  const cards = new Map((network.status?.members ?? []).map((card) => [card.machine_id, card]))
  return rows.map((row) => {
    const card = cards.get(row.machineId), said = state.reports[row.machineId] ?? EMPTY, primary = isPrimary(row.machineId)
    return {
      id: row.machineId, name: shortMachineName(row.name) || row.name, hosted: isHosted(row), online: !row.offline, paused: row.paused,
      version: newestOf(row.version, card?.version),
      track: (primary ? settings?.update_track : said.track) ?? null,
      records: primary ? primaryRecords : said.records, agentsUnknown: !primary && said.agentsUnknown,
      autoAgents: primary ? settings?.auto_update_harnesses ?? false : said.auto,
      update: card?.update ?? null,
      ...(state.activity[row.machineId] ? { activity: state.activity[row.machineId] } : {}),
    }
  })
}
const appRelease = (): AppRelease | null => {
  const { version, manual } = getAppUpdate()
  return version && canCheckForUpdates() ? { version: version.replace(/^v/, ''), manual: manual !== null } : null
}
const planNow = (scope: Scope): UpdatePlan => planUpdates({
  machines: fleetOf(machineRows(machineHub()), getNetwork(), harnessRecords(), latestSettings()), releases: state.releases, app: appRelease(),
  dismissed: dismissedNow, scope,
})
let dismissedNow = {}

/** Every machine, as the plans and the pages read them. */
export function useFleet(): FleetMachine[] {
  const rows = useMachines()
  const network = useNetworkState()
  const records = useHarnessUpdates((s) => s.records)
  const settings = useSettings().settings
  const reports = useUpdateAll((s) => s.reports), activity = useUpdateAll((s) => s.activity)
  return useMemo(() => fleetOf(rows, network, records, settings), [rows, network, records, settings, reports, activity])
}
/** What `scope` has to update now. */
export function useUpdatePlan(scope: Scope): UpdatePlan {
  const machines = useFleet()
  const releases = useUpdateAll((s) => s.releases)
  const dismissed = useHarnessUpdates((s) => s.dismissed)
  const version = useAppUpdate((s) => s.version), manual = useAppUpdate((s) => s.manual)
  dismissedNow = dismissed
  return useMemo(() => planUpdates({ machines, releases, app: appRelease(), dismissed, scope }), [machines, releases, dismissed, version, manual, scope])
}

/** The machines behind on Kybern, those included that someone has to update by hand or that are offline. */
export function useBehind(): ReadonlySet<string> {
  const machines = useFleet()
  const releases = useUpdateAll((s) => s.releases)
  const version = useAppUpdate((s) => s.version)
  return useMemo(() => new Set(machines.filter((machine) => behindOn(machine, { machines, releases, app: appRelease() })).map((machine) => machine.id)), [machines, releases, version])
}

// ---- looking for updates ----

/** The feeds' newest releases. Read after this app's own check, and when someone asks; a build that never checks reads them only then. */
async function readReleases(): Promise<unknown> {
  try { emit({ releases: await newestReleases() }); return null } catch (error) { return error }
}

/** "Check for updates" on a Settings page: ask every machine now, then say what was found. */
export async function checkEveryMachine(scope: 'kybern' | 'agents'): Promise<void> {
  if (state.checking[scope]) return
  emit({ checking: { ...state.checking, [scope]: true } })
  try {
    const failed: SkippedMachine[] = []
    if (scope === 'kybern') {
      const [error] = await Promise.all([readReleases(), checkForAppUpdate(), refreshNetwork(), everyMachine(readMachine)])
      if (error) { toastProblem(error, { action: 'check for updates' }); return }
    } else failed.push(...await lookForAgents())
    const result = checkResult(planNow(scope), scope, failed)
    toast[result.found ? 'info' : 'success'](result.title, { id: 'updates-checked', description: result.description })
  } finally { emit({ checking: { ...state.checking, [scope]: false } }) }
}

/** Every machine asks its agents' feeds now. Answers with those that could not. */
async function lookForAgents(): Promise<SkippedMachine[]> {
  const failed: SkippedMachine[] = []
  await Promise.all(machineRows(machineHub()).filter((row) => !row.offline).map(async (row) => {
    const id = row.machineId
    try {
      const { updates } = await clientOf(id).call('harness_updates.check', {})
      if (isPrimary(id)) await loadHarnessUpdates()
      else report(id, { records: updates, agentsUnknown: false })
    } catch (error) {
      await readRecords(id).catch(() => {})
      failed.push({ id, name: shortMachineName(row.name) || row.name, reason: tooOld(error) ? 'Looks once a day until its Kybern is newer' : 'Didn’t answer' })
    }
  }))
  return failed
}

// ---- the dialog ----

/** Ask before a run that restarts something. What the machines are doing is read while it opens, and anything newer joins the list. */
export function openUpdateAll(scope: Scope) {
  emit({ dialog: scope })
  void everyMachine(readActivity)
  if (scope === 'kybern') return
  emit({ checking: { ...state.checking, everything: true } })
  void lookForAgents().finally(() => emit({ checking: { ...state.checking, everything: false } }))
}
export const closeUpdateAll = () => emit({ dialog: null })

// ---- the run ----

const RUN_KEY = 'kybern.updateAll.run'
const RESTART_TOAST = 'kybern-update-all-restart'
const TICK_MS = 1000
/** Machines too old to push their progress are read again this often while they update. */
const POLL_TICKS = 3
let ticks = 0
let timer: ReturnType<typeof setInterval> | undefined

/** This run is kept in the window that started it, with its process: another window must not take it over while that one lives. */
const keep = (run: Run | null) => save(RUN_KEY, run ? { pid: process.pid, saved: saveRun(run) } : undefined)
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }

function setRun(run: Run | null) {
  if (run === state.run) return
  emit({ run, now: Date.now() })
  keep(run)
  if (!run) { clearInterval(timer); timer = undefined; return }
  timer ??= setInterval(tick, TICK_MS)
}

const seen = (id: string): Seen => {
  const row = machineRows(machineHub()).find((machine) => machine.machineId === id)
  const card = getNetwork().status?.members.find((member) => member.machine_id === id)
  return {
    online: !!row && !row.offline, version: newestOf(row?.version, card?.version),
    records: isPrimary(id) ? harnessRecords() : state.reports[id]?.records ?? null, kybern: updateRuns.get()[id],
    ...(card?.update?.status === 'failed' ? { failure: card.update.message } : {}),
  }
}
/** What a row of the card says about its machine now. */
export const seenNow = seen

/** Start updating what `plan` names. A run that only has failures left makes room for the new one. */
export function startUpdateAll(plan: UpdatePlan, scope: Scope) {
  if (plan.machines.length === 0 || (state.run && !isSettled(state.run))) return
  setRun(startRun(plan, scope, Date.now()))
  look()
}
export function retryUpdateAll(id?: string) { if (state.run) { setRun(retryRun(state.run, Date.now(), id)); look() } }
export const dismissUpdateAll = () => setRun(null)
export function laterUpdateAll() {
  toast.dismiss(RESTART_TOAST)
  if (!state.run) return
  setRun(postponeApp(state.run))
  look()
}

/** One look: move the run on, send what it asks for, and end it once nothing is left. */
function look() {
  const before = state.run
  if (!before) return
  const { run, commands } = advance(before, { seen, idle: state.idle, now: Date.now() })
  setRun(run)
  // A machine that never answered is skipped here, so its row in Settings › Machines stops checking too.
  const silent = run.machines.filter((machine, i) => machine.stage === 'skipped' && before.machines[i]?.stage === 'kybern')
  if (silent.length) updateRuns.accept({ started: [], skipped: silent.map((machine) => ({ machine_id: machine.id, reason: machine.note ?? UPDATE_THERE })) }, getNetwork().status?.members ?? [])
  for (const command of commands) void send(command)
  announceRestart(run)
  if (!isSettled(run)) return
  if (isSettled(before) && run === before) return
  finish(run)
}

function finish(run: Run) {
  const result = runResult(run)
  if (isOver(run)) setRun(null)
  if (!result) return
  if (result.failed) toast.problem(result.title, { id: 'update-all', description: result.description, action: { label: 'Retry', onClick: () => retryUpdateAll() }, ...(result.detail ? { secondary: { label: 'Copy', onClick: () => { void writeClipboardText(result.detail!).catch(() => {}) } } } : {}) })
  else toast.success(result.title, { id: 'update-all', description: result.description })
}

function tick() {
  const run = state.run
  if (!run) return
  ticks++
  emit({ now: Date.now() })
  if (run.app?.phase === 'ready' || run.app?.phase === 'countdown') void readIdle()
  if (ticks % POLL_TICKS === 0) for (const machine of run.machines) if (isActive(machine) && machine.asked === 'yes' && machine.offlineSince === null) void poll(machine.id, machine.stage)
  look()
}

async function poll(id: string, stage: string) {
  if (stage === 'agents') return readRecords(id).catch(() => {})
  // The network pushes a member's progress; a saved machine outside it, or an older one, is asked.
  const card = getNetwork().status?.members.find((member) => member.machine_id === id)
  if (card?.features?.includes(NETWORK_FEATURES.updateProgress)) return
  try {
    const update = await clientOf(id).call('daemon_update.status', {})
    const row = updateRuns.get()[id]
    if (row) updateRuns.reconcile([{ ...card, machine_id: id, name: row.name, os: card?.os ?? '', status: 'online', version: update.current_version, update }])
  } catch { /* restarting, or away */ }
}

/** Anything on this computer a restart would end: the daemon's own rule, asked before and during the countdown. */
async function readIdle() {
  const hosted = machineRows(machineHub()).find(isHosted)
  if (!hosted) return
  let idle = false
  try { const activity = await clientOf(hosted.machineId).call('daemon.activity', {}); idle = activityIdle(activity) && !activity.sign_ins } catch { /* not knowing is not idle */ }
  if (idle !== state.idle) { emit({ idle }); look() }
}

async function send(command: Command) {
  if (command.type === 'download') return
  if (command.type === 'install') { toast.dismiss(RESTART_TOAST); await installAppUpdate(); return afterInstall() }
  const { id } = command
  const act = command.type === 'agents' ? 'update its agents' : 'update Kybern'
  try {
    if (command.type === 'agents') {
      const client = clientOf(id)
      for (const kind of command.kinds) await client.call('harness_updates.run', { kind })
      await readRecords(id)
    } else {
      const update = await retryMachineUpdate(id)
      if (update.status === 'unsupported') return refuse(id, 'too_old', plainRefusal(update.message))
    }
    if (state.run) setRun(requestTaken(state.run, id, Date.now()))
  } catch (error) {
    const view = describe(error, { action: act })
    const kind = view.kind === 'offline' || view.kind === 'machine_offline' ? 'offline' as const : view.kind === 'update_needed' ? 'too_old' as const : 'failed' as const
    return refuse(id, kind, kind === 'too_old' ? (command.type === 'agents' ? AGENTS_TOO_OLD : UPDATE_THERE) : view.body)
  }
  look()
}
function refuse(id: string, kind: 'offline' | 'too_old' | 'failed', note: string) {
  if (state.run) setRun(requestRefused(state.run, id, { kind, note }))
  look()
}

async function download() {
  const problem = await prepareAppUpdate()
  if (state.run?.app?.phase !== 'download') return
  await readIdle()
  if (state.run) setRun(problem ? appFailed(state.run, problem) : appDownloaded(state.run))
  look()
}
/** The app is still here: the install did not go through (it toasted why), or another request restarts it. */
function afterInstall() {
  const { phase, error } = getAppUpdate()
  if (phase === 'installing' || !state.run) return
  setRun(appFailed(state.run, error ?? 'Kybern didn’t restart. Try again.'))
  look()
}

let cardOpen = false
/** The rail card is open: it shows the countdown and Later itself. */
export function updateCardOpen(open: boolean) { cardOpen = open; if (state.run) announceRestart(state.run) }

/** The countdown for who has the card closed. */
function announceRestart(run: Run) {
  if (run.app?.phase !== 'countdown' || cardOpen) { if (restartShown) { restartShown = false; toast.dismiss(RESTART_TOAST) } return }
  if (restartShown) return
  restartShown = true
  toast.info('Restarting Kybern in a few seconds', { id: RESTART_TOAST, duration: Infinity, cancel: { label: 'Later', onClick: laterUpdateAll } })
}
let restartShown = false

/** The download starts with the run, beside the machines (and again after a retry). */
function downloadWhenAsked(run: Run | null) { if (run?.app?.phase === 'download' && !downloading) { downloading = true; void download().finally(() => { downloading = false }) } }
let downloading = false

// ---- following the machines ----

/** Mount once. Reads every other machine when it connects, follows what it says, and keeps the run going. */
export function UpdateAllFollower() {
  const rows = useMachines()
  const network = useNetwork()
  const run = useUpdateAll((s) => s.run)
  const checkedAt = useAppUpdate((s) => s.checkedAt)
  const primaryRecords = useHarnessUpdates((s) => s.records)
  dismissedNow = useHarnessUpdates((s) => s.dismissed)
  const online = rows.filter((row) => !row.offline && !isPrimary(row.machineId)).map((row) => row.machineId).join(' ')
  useEffect(() => {
    const stops = online.split(' ').filter(Boolean).flatMap((id) => {
      let client: KybernClient
      try { client = clientOf(id) } catch { return [] }
      void readMachine(id)
      return [
        client.onNotification(HARNESS_UPDATES_CHANGED_NOTIFICATION, (params) => report(id, { records: (params as { updates: HarnessUpdate[] }).updates, agentsUnknown: false })),
        client.onNotification('settings.changed', (params) => { const settings = (params as { settings?: Settings } | null)?.settings; if (settings) adoptSettings(id, settings) }),
      ]
    })
    return () => { for (const stop of stops) stop() }
  }, [online])
  // Other machines can be behind a release this app already has, or never takes: read the feeds when it reads its own.
  const many = rows.length > 1
  useEffect(() => { if (many && checkedAt && canCheckForUpdates()) void readReleases() }, [many, checkedAt])
  // The run this app restarted in the middle of.
  useEffect(() => {
    const kept = load<{ pid?: number; saved?: string } | null>(RUN_KEY, null)
    if (!kept?.saved || (kept.pid && kept.pid !== process.pid && alive(kept.pid))) return
    let version: string | null = null
    try { version = desktopVersion() } catch { /* an app without a version has no run to go on with */ }
    const back = restoreRun(kept.saved, version, Date.now())
    if (!back) return keep(null)
    setRun(back)
    look()
    if (state.run && isSettled(state.run)) finish(state.run)
  }, [])
  useEffect(() => downloadWhenAsked(run), [run])
  useEffect(() => { look() }, [rows, network, primaryRecords])
  useEffect(() => updateRuns.subscribe(look), [])
  useEffect(() => () => { clearInterval(timer); timer = undefined }, [])
  return null
}
