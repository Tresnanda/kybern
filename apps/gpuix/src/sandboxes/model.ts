// What the setup, Settings and the Run on picker show, worked out from plain data: how far the setup is, what "New sandbox" can
// be and which of a project's sandboxes a thread can join.
import { listed, mayBeSignedInAt } from '../../../../packages/kybern-client/src/sandboxSignIns.ts'
import { agentBlocker } from '../../../../packages/kybern-client/src/sandboxAgentChoice.ts'
import { listedName, listedWord, sandboxesInOrder } from '../../../../packages/kybern-client/src/sandboxList.ts'
import { holdsThreads, sameSystem, sizesFor, systemsToChoose, unusualSystem } from '../../../../packages/kybern-client/src/sandboxSystems.ts'
import { PROVIDER_LABEL } from '../shared/lib/format.ts'
import type { MachineId, ProjectId, ProviderKind, SandboxAhead, SandboxListItem, SandboxServiceInfo, SandboxSignIn, SandboxSizeInfo, SandboxStage, SandboxSystem, SandboxSystemInfo, Thread } from '../../../../packages/kybern-client/src/types.ts'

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
export interface SandboxTarget { service: string; size?: string; /** What it runs; unset for the standard system. */ system?: SandboxSystem; boxId?: string; /** The person chose a new one: the daemon doesn't take one that was made ahead of time (`sandboxes.create`) instead. */ fresh?: true; /** The machine that keeps the sandbox `boxId`, so the thread starts there; unset for this computer. */ home?: MachineId }

/** A connected service and what it offers; no sizes while they aren't known yet, and no systems where there is one. */
export interface SandboxOffer { service: string; name: string; sizes: readonly SandboxSizeInfo[]; systems?: readonly SandboxSystemInfo[] }

export const sandboxOffers = (services: readonly SandboxServiceInfo[], sizes: Readonly<Record<string, readonly SandboxSizeInfo[] | undefined>>): SandboxOffer[] =>
  services.filter(isConnected).map((service) => {
    const systems = systemsToChoose(service)
    return { service: service.id, name: service.name, sizes: sizes[service.id] ?? [], ...(systems.length ? { systems } : {}) }
  })

/** What a new chat's sandbox can run at a service; none where there is nothing to choose. */
export const chatSystems = (offer: SandboxOffer | undefined): readonly SandboxSystem[] => (offer?.systems ?? []).flatMap((info) => (info.in_chats ? [info.system] : []))
/** The one a new chat gets: `wanted` while the service has it, else the standard one, which is unset. */
const chatSystem = (offer: SandboxOffer, wanted: SandboxSystem | undefined): SandboxSystem | undefined =>
  (wanted && unusualSystem(wanted) && chatSystems(offer).includes(wanted) ? wanted : undefined)

export const systemInfo = (offer: SandboxOffer | undefined, system: SandboxSystem | undefined): SandboxSystemInfo | undefined => offer?.systems?.find((info) => sameSystem(info.system, system))

/** The size used last at a service while it is still offered, else the service's usual one. */
export function preferredSize(offer: SandboxOffer, last: string | undefined): string | undefined {
  if (!offer.sizes.length) return last
  return (offer.sizes.find((size) => size.id === last) ?? offer.sizes.find((size) => size.default) ?? offer.sizes[0]!).id
}

/** What was used last: the service, the size at each of them, and the project's own system. */
export interface LastSandbox { service?: string | undefined; sizes: Readonly<Record<string, string>>; system?: SandboxSystem | undefined }

/** What a chat gets without another choice: the sandbox that was made for its project, else a new one at the service used last
 *  while it is connected, else at the first. */
export function defaultSandbox(offers: readonly SandboxOffer[], last: LastSandbox, existing: readonly ExistingSandbox[] = []): SandboxTarget | null {
  const offer = offers.find((item) => item.service === last.service) ?? offers[0]
  if (!offer) return null
  const system = chatSystem(offer, last.system)
  const made = madeAhead(existing, offer.service, system) ?? existing.find((box) => box.ahead && sameSystem(box.system, system))
  return made ? joining(made) : newSandbox(offer, last.sizes[offer.service], system)
}

/** One with another system isn't what the person would get. */
const madeAhead = (existing: readonly ExistingSandbox[], service: string, system: SandboxSystem | undefined) => existing.find((box) => box.ahead && box.service === service && sameSystem(box.system, system))
const joining = (box: ExistingSandbox): SandboxTarget => ({ service: box.service, boxId: box.boxId, ...(box.system ? { system: box.system } : {}), ...(box.home ? { home: box.home } : {}) })

function newSandbox(offer: SandboxOffer, wanted: string | undefined, system: SandboxSystem | undefined): SandboxTarget {
  const size = preferredSize({ ...offer, sizes: sizesFor(systemInfo(offer, system), offer.sizes) }, wanted)
  return { service: offer.service, ...(size ? { size } : {}), ...(system ? { system } : {}) }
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
  /** Unset for the standard one. */
  system?: SandboxSystem
  /** It was made with New sandbox: the project's threads go there without another choice. */
  ahead?: true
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
      const system = there.find((thread) => thread.sandbox!.system)?.sandbox!.system
      const home = homeOf(latest)
      return { at: since, box: { boxId, service, ...(home ? { home } : {}), name: name || title, state: joinState(there), ...(name ? { title } : {}), ...(size ? { size } : {}), ...(system ? { system } : {}) } }
    })
    .sort((a, b) => b.at.localeCompare(a.at))
    .map(({ box }) => box)
}

/** `existing` with the sandboxes that were made for the project ahead of its threads, those first: the daemon lists the one a new
 *  thread joins first. One that `threads` name in another state, such as one being deleted, stays out. */
export function withAhead(existing: readonly ExistingSandbox[], made: readonly { box: SandboxAhead; home?: MachineId | undefined }[], threads: readonly Pick<Thread, 'sandbox'>[]): ExistingSandbox[] {
  const named = new Set(threads.map((thread) => thread.sandbox?.box_id))
  const ahead = made.flatMap(({ box, home }): ExistingSandbox[] => {
    if (box.deleting || (box.stage !== 'making' && box.stage !== 'ready')) return []
    const there = existing.find((one) => one.boxId === box.box_id)
    if (there) return [{ ...there, ahead: true }]
    if (named.has(box.box_id)) return []
    return [{ boxId: box.box_id, service: box.service, ...(home ? { home } : {}), name: box.name, state: box.stage === 'making' ? 'Setting up' : box.state === 'asleep' ? 'Asleep' : 'Awake', ...(box.size ? { size: box.size } : {}), ...(box.system ? { system: box.system } : {}), ahead: true }]
  })
  const ids = new Set(ahead.map((box) => box.boxId))
  return [...ahead, ...existing.filter((box) => !ids.has(box.boxId))]
}

/** `existing` with the sandboxes that only the machines' own lists have: no thread of `threads` is in one where only agents work, or
 *  whose threads are too old to be loaded. One that `threads` name in another state stays out, as in `withAhead`. */
export function withListed(existing: readonly ExistingSandbox[], kept: readonly (Omit<SandboxListItem, 'cost'> & { machineId?: MachineId })[], offers: readonly SandboxOffer[], threads: readonly Pick<Thread, 'sandbox'>[]): ExistingSandbox[] {
  const known = new Set([...existing.map((box) => box.boxId), ...threads.map((thread) => thread.sandbox?.box_id)])
  const more = kept.filter((item) => !item.prepared && !item.ahead && item.state !== 'failed' && item.state !== 'deleting' && !known.has(item.box_id))
  return [...existing, ...sandboxesInOrder(more).map((item): ExistingSandbox => {
    const size = offers.find((offer) => offer.service === item.service)?.sizes.find((one) => one.cpus === item.cpus && one.memory_mb === item.memory_mb)?.id
    const title = item.used_by.at(-1)?.title
    return {
      boxId: item.box_id, service: item.service, ...(item.machineId ? { home: item.machineId } : {}), name: item.name || title || listedName(item),
      state: item.state === 'on' ? 'Awake' : listedWord(item), ...(item.name && title ? { title } : {}), ...(size ? { size } : {}), ...(item.system ? { system: item.system } : {}),
    }
  })]
}

/** Without those that a chat has no use for: at a service that is gone, or with a system that isn't a place to work in. */
export const forChats = (existing: readonly ExistingSandbox[], offers: readonly SandboxOffer[]): ExistingSandbox[] => existing.filter((box) => {
  if (!holdsThreads(box.system)) return false
  const offer = offers.find((item) => item.service === box.service)
  const info = systemInfo(offer, box.system)
  return offer && (!info || info.in_chats)
})

function joinState(there: readonly Thread[]): string {
  if (there.some((thread) => thread.sandbox!.stage === 'asleep')) return 'Asleep'
  if (there.some((thread) => thread.sandbox!.stage === 'starting')) return 'Starting'
  const working = there.filter((thread) => thread.sandbox!.stage === 'working').length
  return working === 0 ? 'Awake' : working === 1 ? '1 agent working' : `${working} agents working`
}

/** The target as it still stands: a sandbox that is gone or closing becomes a new one, and so does a size nobody offers. */
export function settledTarget(target: SandboxTarget, offers: readonly SandboxOffer[], existing: readonly ExistingSandbox[], last: LastSandbox): SandboxTarget | null {
  const joined = target.boxId ? existing.find((box) => box.boxId === target.boxId) : undefined
  if (joined) return joining(joined)
  const offer = offers.find((item) => item.service === target.service)
  if (!offer) return defaultSandbox(offers, last, existing)
  const system = chatSystem(offer, last.system)
  const made = target.fresh ? undefined : madeAhead(existing, target.service, system)
  return made ? joining(made) : { ...newSandbox(offer, target.size ?? last.sizes[offer.service], system), ...(target.fresh ? { fresh: true } : {}) }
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
