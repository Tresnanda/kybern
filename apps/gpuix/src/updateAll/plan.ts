// What "Update all" would do: which machines are behind on Kybern or on their agents, and which are left out and why. Pure, so the
// rules are tested without a window. The flow is T3 Code's (`updateEverything.logic.ts`, MIT): this computer first in the list,
// the others after it, and a machine nobody can reach or update is named with its reason.
import type { DaemonUpdate, HarnessUpdate, ProviderKind, UpdateTrack } from '../../../../packages/kybern-client/src/types.ts'
import { compareVersions } from '../../../../packages/kybern-client/src/updateRun.ts'
import { offeredUpdates, type Dismissed } from '../harnessUpdates/model.ts'
import { AGENT_NAMES } from '../onboarding/model.ts'

/** What one button updates: Kybern and the agents (the rail), or one of them (Settings › Machines, Settings › Agents). */
export type Scope = 'everything' | 'kybern' | 'agents'

/** One machine as this window knows it. */
export interface FleetMachine {
  id: string
  name: string
  /** The computer this app runs on: its Kybern is this app, which updates last. */
  hosted: boolean
  online: boolean
  paused: boolean
  version: string | null
  /** The releases it takes. `null` while unread, and on a Kybern from before tracks. */
  track: UpdateTrack | null
  /** Its agents' update records. `null` while unread. */
  records: readonly HarnessUpdate[] | null
  /** Its Kybern has no agent updates, or does not let this app read them. */
  agentsUnknown?: boolean
  /** Its agents update on their own, so nothing has to be offered for them. */
  autoAgents: boolean
  /** What its Kybern last said about its own update. */
  update?: DaemonUpdate | null
  /** Threads at work, and terminals a restart would close. Absent until asked. */
  activity?: { threads: number; terminals: number }
}

/** The newest release of each track, as the feeds name it. */
export interface Releases { stable: string | null; dev: string | null }
/** This app's own pending release. `manual`: it cannot install it itself (a deb or rpm). */
export interface AppRelease { version: string; manual: boolean }

export interface PlannedAgent { kind: ProviderKind; version: string }
export interface PlannedMachine {
  id: string
  name: string
  hosted: boolean
  /** The Kybern version it moves to, or `null` when it stays. */
  kybern: string | null
  agents: PlannedAgent[]
  threads: number
  terminals: number
}
export interface SkippedMachine { id: string; name: string; reason: string }
export interface UpdatePlan { machines: PlannedMachine[]; skipped: SkippedMachine[] }

export interface PlanInput {
  machines: readonly FleetMachine[]
  releases: Releases
  app: AppRelease | null
  dismissed: Dismissed
  scope: Scope
}

/** The row of this app where its own machine is not among the machines (the window is at another one). */
export const APP_ROW = 'this-app'

const isPrerelease = (version: string) => version.replace(/^v/, '').includes('-')
const newest = (versions: Iterable<string | null | undefined>): string | null => {
  let best: string | null = null
  for (const version of versions) if (version && compareVersions(version, version) === 0 && (best === null || (compareVersions(version, best) ?? 0) > 0)) best = version.replace(/^v/, '')
  return best
}

/** Stable unless it says Dev; one that said nothing follows the kind of build it runs. */
const trackOf = (machine: FleetMachine): UpdateTrack => machine.track ?? (machine.version && isPrerelease(machine.version) ? 'dev' : 'stable')

/**
 * The newest Kybern a machine would take: what the feeds offer on its track, and what its other machines already run. A Stable
 * machine never takes a Dev build, so a Dev release elsewhere does not make it "behind".
 */
export function targetVersion(machine: FleetMachine, { machines, releases, app }: Pick<PlanInput, 'machines' | 'releases' | 'app'>): string | null {
  const takes = (version: string | null | undefined) => (version && (trackOf(machine) === 'dev' || !isPrerelease(version)) ? version : null)
  return newest([releases.stable, releases.dev, app?.version, ...machines.flatMap((other) => [other.version, other.update?.latest_version])].map(takes))
}

/** The version a machine is behind, or `null` when it runs the newest it would take (or nobody knows what it runs). */
export function behindOn(machine: FleetMachine, input: Pick<PlanInput, 'machines' | 'releases' | 'app'>): string | null {
  // This computer's Kybern is the app: only its own updater knows whether it can move.
  if (machine.hosted) return input.app?.version ?? null
  const target = targetVersion(machine, input)
  return target && machine.version && (compareVersions(target, machine.version) ?? 0) > 0 ? target : null
}

/** Why a machine that is behind cannot be updated from here; `null` when it can. */
function kybernBlocked(machine: FleetMachine, app: AppRelease | null): string | null {
  if (machine.hosted) return app?.manual ? 'Download the new package for this computer' : null
  const said = machine.update
  // "Managed by the Kybern desktop app" answers a check, not a request: the app there installs it when asked.
  if (said?.status !== 'unsupported' || said.message.startsWith('Managed by')) return null
  return plainRefusal(said.message)
}

/** A machine's own reason in a few words. A package's answer carries the whole command, with the version it was asked for. */
export function plainRefusal(message: string): string {
  const text = message.trim()
  if (text.startsWith('Needs an update')) return 'Install the new package on that machine'
  if (!text || text === 'Updates with the app') return UPDATE_THERE
  return text
}
export const UPDATE_THERE = 'Update Kybern on that machine'
export const AGENTS_TOO_OLD = 'Its Kybern is too old to update agents from here'

/** The plan for `scope`. The rail leaves out agents that update on their own and versions someone skipped; Settings › Agents names them all. */
export function planUpdates(input: PlanInput): UpdatePlan {
  const { scope, app } = input
  const plan: UpdatePlan = { machines: [], skipped: [] }
  const hosted = input.machines.filter((machine) => machine.hosted)
  if (app && scope !== 'agents' && hosted.length === 0) {
    if (app.manual) plan.skipped.push({ id: APP_ROW, name: 'This app', reason: 'Download the new package for this computer' })
    else plan.machines.push({ id: APP_ROW, name: 'This app', hosted: true, kybern: app.version, agents: [], threads: 0, terminals: 0 })
  }
  for (const machine of [...hosted, ...input.machines.filter((other) => !other.hosted)]) {
    const skip = (reason: string) => plan.skipped.push({ id: machine.id, name: machine.name, reason })
    if (machine.paused) { skip('Paused'); continue }
    if (!machine.online) { skip('Offline'); continue }
    const behind = scope === 'agents' ? null : behindOn(machine, input)
    const blocked = behind ? kybernBlocked(machine, app) : null
    const kybern = blocked ? null : behind
    const offered = scope === 'kybern' || (scope === 'everything' && machine.autoAgents) ? [] : offeredUpdates(machine.records ?? [], scope === 'agents' ? {} : input.dismissed)
    const agents = offered.map((record) => ({ kind: record.kind, version: record.latest_version! }))
    if (blocked) skip(blocked)
    // A machine about to get a newer Kybern can have its agents updated after that.
    else if (machine.agentsUnknown && scope !== 'kybern' && !kybern) skip(AGENTS_TOO_OLD)
    if (kybern || agents.length) plan.machines.push({ id: machine.id, name: machine.name, hosted: machine.hosted, kybern, agents, threads: machine.activity?.threads ?? 0, terminals: kybern ? machine.activity?.terminals ?? 0 : 0 })
  }
  return plan
}

export const agentName = (kind: ProviderKind) => AGENT_NAMES[kind] ?? kind
const list = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' })
export const joinNames = (names: readonly string[]) => list.format(names)
export const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** "Kybern and Codex": what a machine gets, short enough for its row. The dialog names every agent. */
export function contents(machine: PlannedMachine): string {
  const names = [...(machine.kybern ? ['Kybern'] : []), ...machine.agents.map((agent) => agentName(agent.kind))]
  return names.length <= 2 ? joinNames(names) : joinNames([...(machine.kybern ? ['Kybern'] : []), count(machine.agents.length, 'agent')])
}

/** What confirming does to work in progress. A machine waits for its threads (the daemon never stops one), but a restart ends its open terminals. */
export function consequences(plan: UpdatePlan): string | null {
  const terminals = plan.machines.reduce((sum, machine) => sum + machine.terminals, 0)
  const said = [
    plan.machines.some((machine) => machine.threads > 0) ? 'Running threads finish first.' : null,
    terminals ? `${count(terminals, 'open terminal')} will close.` : null,
  ].filter((line) => line !== null)
  return said.length ? said.join(' ') : null
}

/** One line per machine for the tooltip of "Update all" in Settings › Agents: "Studio PC: Codex, Claude Code". */
export const agentLines = (plan: UpdatePlan) => plan.machines.filter((machine) => machine.agents.length).map((machine) => `${machine.name}: ${machine.agents.map((agent) => agentName(agent.kind)).join(', ')}`)

/** What "Check for updates" says when it is done. `failed`: machines that could not be asked. */
export function checkResult(plan: UpdatePlan, scope: Exclude<Scope, 'everything'>, failed: readonly SkippedMachine[] = []): { title: string; description?: string; found: boolean } {
  const unasked = new Map([...plan.skipped, ...failed].map((machine) => [machine.id, machine]))
  const description = [...unasked.values()].map((machine) => `${machine.name}: ${machine.reason.charAt(0).toLowerCase()}${machine.reason.slice(1)}`).join('\n')
  const found = plan.machines.length > 0
  const what = scope === 'kybern' ? 'Kybern' : 'Agents'
  const title = found ? `${what} can update on ${count(plan.machines.length, 'machine')}`
    : unasked.size ? 'No updates on the machines that answered'
    : scope === 'kybern' ? 'Every machine has the newest Kybern' : 'Every agent is up to date'
  return { title, found, ...(description ? { description } : {}) }
}
