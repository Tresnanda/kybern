// What the Sandboxes page, Settings and the Run on picker show, worked out from plain data: the page's groups, how far the
// setup is, what "New sandbox" can be and which of a project's sandboxes a thread can join. The words come from
// `packages/kybern-client/src/sandboxes.ts`, which the phone reads too.
import {
  SANDBOX_GROUPS, sandboxLabel, sandboxThreadState,
  type SandboxGroup, type SandboxThreadState,
} from '../../../../packages/kybern-client/src/sandboxes.ts'
import { listed, mayBeSignedInAt } from '../../../../packages/kybern-client/src/sandboxSignIns.ts'
import { agentBlocker } from '../../../../packages/kybern-client/src/sandboxAgentChoice.ts'
import { PROVIDER_LABEL } from '../shared/lib/format.ts'
import type { MachineId, ProjectId, ProviderKind, SandboxServiceInfo, SandboxSignIn, SandboxSizeInfo, SandboxStage, Thread } from '../../../../packages/kybern-client/src/types.ts'

// ---- the page ----

export interface SandboxRow<T extends Thread = Thread> {
  thread: T
  state: SandboxThreadState
}
export interface SandboxRowGroup<T extends Thread = Thread> { id: SandboxGroup; title: string; rows: SandboxRow<T>[] }

/** Under a row's title: the project, unless the sandbox is named after it, and the sandbox. */
export function placeLabel({ thread }: SandboxRow, project: string | undefined): string {
  const name = sandboxLabel(thread.sandbox!)
  const slug = project?.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  return [slug && /^-\d+$/.test(name.slice(slug.length)) && name.startsWith(slug) ? null : project, name].filter(Boolean).join(' · ')
}

const since = (row: SandboxRow) => Date.parse(row.thread.sandbox!.since) || 0

/**
 * The page's groups, without the empty ones. Newest first; under Needs you, what waits for the person comes before what is
 * only finished. Threads that share a sandbox stand next to each other, at the place of the first of them.
 */
export function sandboxGroups<T extends Thread>(threads: readonly T[]): SandboxRowGroup<T>[] {
  const rows = threads.flatMap((thread): SandboxRow<T>[] => {
    const state = sandboxThreadState(thread)
    return state ? [{ thread, state }] : []
  })
  return SANDBOX_GROUPS.flatMap(({ id, title }) => {
    const mine = rows.filter((row) => row.state.group === id).sort((a, b) => Number(b.state.urgent) - Number(a.state.urgent) || since(b) - since(a))
    return mine.length ? [{ id, title, rows: besideEachOther(mine) }] : []
  })
}

function besideEachOther<T extends Thread>(rows: readonly SandboxRow<T>[]): SandboxRow<T>[] {
  const out: SandboxRow<T>[] = []
  const placed = new Set<string>()
  for (const row of rows) {
    if (placed.has(row.thread.id)) continue
    const box = row.thread.sandbox!.box_id
    for (const next of box ? rows.filter((other) => other.thread.sandbox!.box_id === box) : [row]) {
      placed.add(next.thread.id)
      out.push(next)
    }
  }
  return out
}

// ---- setup ----

export interface SandboxSetupState {
  /** Connected, and its key wasn't refused. */
  services: SandboxServiceInfo[]
  /** The agents that can work: signed in through Kybern, or at a connected service itself. */
  agents: SandboxSignIn[]
  connected: boolean
  signedIn: boolean
  /** The connected services that may have a sign-in which they don't tell Kybern of. */
  maybeAt: string[]
  /** A thread can start: somebody signed in, or the first thread finds out whether they did. */
  ready: boolean
}

export const isConnected = (service: SandboxServiceInfo) => service.connected && service.problem?.kind !== 'signed_out'

export function setupState(services: readonly SandboxServiceInfo[], signIns: readonly SandboxSignIn[]): SandboxSetupState {
  const connected = services.filter(isConnected)
  const agents = signIns.filter((agent) => agent.status === 'signed_in' || connected.some((service) => throughService(agent, service.id) === 'service'))
  const maybeAt = mayBeSignedInAt(connected, signIns)
  return { services: connected, agents, connected: connected.length > 0, signedIn: agents.length > 0, maybeAt, ready: connected.length > 0 && (agents.length > 0 || maybeAt.length > 0) }
}

/** What step 2 was done with: "Claude Code", or "Claude Code and Codex at Boat" when that is where the person signed in. */
export function signedInResult(setup: SandboxSetupState): string {
  const names = setup.agents.map((agent) => PROVIDER_LABEL[agent.agent] ?? agent.agent)
  if (!names.length || setup.agents.some((agent) => agent.status === 'signed_in')) return names.join(', ')
  const at = setup.services.filter((service) => setup.agents.some((agent) => throughService(agent, service.id) === 'service')).map((service) => service.name)
  return `${listed(names, 'and')} at ${listed(at, 'and')}`
}

/** A thread may be sent: the setup is done, or a sign-in at a service waits only for the GitHub switch, which the project may
 *  have on. The daemon says so where it hasn't. */
export function canStart(services: readonly SandboxServiceInfo[], signIns: readonly SandboxSignIn[]): boolean {
  const setup = setupState(services, signIns)
  return setup.ready || setup.services.some((service) => signIns.some((agent) => agentBlocker(agent.agent, signIns, service.id) === null))
}

const throughService = (signIn: SandboxSignIn, service: string) => signIn.services?.find((entry) => entry.service === service)?.through

export { agentBlocker }

// ---- Run on ----

/** Where the next chat runs when it isn't a computer: a new sandbox, or one that is there (`boxId`). Without a `size` the
 *  service's sizes aren't known yet, and it gives its usual one. */
export interface SandboxTarget { service: string; size?: string; boxId?: string; /** The person chose a new one: the daemon doesn't take one that was made ahead of time (`sandboxes.create`) instead. */ fresh?: true; /** The machine that keeps the sandbox `boxId`, so the thread starts there; unset for this computer. */ home?: MachineId }

/** A connected service and what it offers; no sizes while they aren't known yet. */
export interface SandboxOffer { service: string; name: string; sizes: readonly SandboxSizeInfo[] }

export const sandboxOffers = (services: readonly SandboxServiceInfo[], sizes: Readonly<Record<string, readonly SandboxSizeInfo[] | undefined>>): SandboxOffer[] =>
  services.filter(isConnected).map((service) => ({ service: service.id, name: service.name, sizes: sizes[service.id] ?? [] }))

/** The size used last at a service while it is still offered, else the service's usual one. */
export function preferredSize(offer: SandboxOffer, last: string | undefined): string | undefined {
  if (!offer.sizes.length) return last
  return (offer.sizes.find((size) => size.id === last) ?? offer.sizes.find((size) => size.default) ?? offer.sizes[0]!).id
}

/** What was used last: the service, and the size at each of them. */
export interface LastSandbox { service?: string | undefined; sizes: Readonly<Record<string, string>> }

/** The new sandbox a chat gets without another choice: at the service used last while it is connected, else at the first. */
export function defaultSandbox(offers: readonly SandboxOffer[], last: LastSandbox): SandboxTarget | null {
  const offer = offers.find((item) => item.service === last.service) ?? offers[0]
  return offer ? newSandbox(offer, last.sizes[offer.service]) : null
}

function newSandbox(offer: SandboxOffer, wanted: string | undefined): SandboxTarget {
  const size = preferredSize(offer, wanted)
  return { service: offer.service, ...(size ? { size } : {}) }
}

export interface ExistingSandbox {
  boxId: string
  service: string
  /** The machine that keeps it; unset for this computer. */
  home?: MachineId
  /** Its own name; the title of what is in it on a daemon that gives it none. */
  name: string
  /** What its agents do now. */
  state: string
  /** The thread that used it last, unless that is its name. */
  title?: string
  /** The id of its size; absent when none was asked for. */
  size?: string
}

const CAN_JOIN: ReadonlySet<SandboxStage> = new Set(['starting', 'working', 'idle', 'asleep'])

/** The project's sandboxes a new thread can join, asleep ones included, with what is in them. Newest first. `homeOf` is the machine
 *  that keeps a thread, unset for this computer. */
export function joinableSandboxes<T extends Thread>(threads: readonly T[], projectId: ProjectId | null | undefined, homeOf: (thread: T) => MachineId | undefined = () => undefined): ExistingSandbox[] {
  const boxes = new Map<string, T[]>()
  for (const thread of threads) {
    const box = thread.sandbox?.box_id
    if (!box || thread.project_id !== projectId || thread.status === 'archived') continue
    boxes.set(box, [...(boxes.get(box) ?? []), thread])
  }
  return [...boxes].filter(([, there]) => there.every((thread) => CAN_JOIN.has(thread.sandbox!.stage)))
    .map(([boxId, there]) => {
      const latest = there.reduce((a, b) => (b.sandbox!.since > a.sandbox!.since ? b : a))
      const { service, since } = latest.sandbox!
      const title = latest.title || 'Untitled'
      const name = there.find((thread) => thread.sandbox!.name)?.sandbox!.name
      const size = there.find((thread) => thread.sandbox!.size)?.sandbox!.size
      const home = homeOf(latest)
      return { at: since, box: { boxId, service, ...(home ? { home } : {}), name: name || title, state: joinState(there), ...(name ? { title } : {}), ...(size ? { size } : {}) } }
    })
    .sort((a, b) => b.at.localeCompare(a.at))
    .map(({ box }) => box)
}

function joinState(there: readonly Thread[]): string {
  if (there.some((thread) => thread.sandbox!.stage === 'asleep')) return 'Asleep'
  if (there.some((thread) => thread.sandbox!.stage === 'starting')) return 'Starting'
  const working = there.filter((thread) => thread.sandbox!.stage === 'working').length
  return working === 0 ? 'Awake' : working === 1 ? '1 agent working' : `${working} agents working`
}

/** The target as it still stands: a sandbox that is gone or closing becomes a new one, and so does a size nobody offers. */
export function settledTarget(target: SandboxTarget, offers: readonly SandboxOffer[], existing: readonly ExistingSandbox[], last: LastSandbox): SandboxTarget | null {
  const joined = target.boxId ? existing.find((box) => box.boxId === target.boxId) : undefined
  if (joined) return { service: target.service, boxId: joined.boxId, ...(joined.home ? { home: joined.home } : {}) }
  const offer = offers.find((item) => item.service === target.service)
  return offer ? { ...newSandbox(offer, target.size ?? last.sizes[offer.service]), ...(target.fresh ? { fresh: true } : {}) } : defaultSandbox(offers, last)
}

// ---- agents ----

/** The agents to offer, the person's default one first; the daemon's order otherwise. */
export function agentsInOrder(signIns: readonly SandboxSignIn[], preferred: ProviderKind | undefined): SandboxSignIn[] {
  return [...signIns].sort((a, b) => Number(b.agent === preferred) - Number(a.agent === preferred))
}

/** What the button beside an agent does, by the best way it can be signed in. */
export function signInVerb(signIn: Pick<SandboxSignIn, 'methods' | 'status'>): string {
  const method = signIn.methods[0]
  return method === 'account' ? 'Choose account' : method === 'api_key' ? 'Add API key' : signIn.status === 'expired' ? 'Sign in again' : 'Sign in'
}
