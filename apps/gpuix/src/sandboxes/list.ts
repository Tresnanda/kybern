// The sandboxes of every machine in reach, and what they cost this month, for the Sandboxes page and for the questions that name
// who uses them. Each machine lists only its own; what they cost is one answer about all of them, asked here and never added up.
// A machine from before `sandboxes.list` is asked for its threads instead, which say what is in which sandbox.
import { useEffect, useSyncExternalStore } from 'react'
import type { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import { asError } from '../../../../packages/kybern-client/src/problem.ts'
import { personTimeZone } from '../../../../packages/kybern-client/src/sandboxCost.ts'
import { sandboxesInOrder, sandboxesOfThreads } from '../../../../packages/kybern-client/src/sandboxList.ts'
import { SANDBOXES_CHANGED_NOTIFICATION, SANDBOXES_FEATURE, SANDBOXES_LIST_FEATURE, type MachineId, type SandboxesCostResult, type SandboxListItem, type Thread } from '../../../../packages/kybern-client/src/types.ts'
import { isMachineAway, liveMachines, useLiveMachines } from '../machines/away.ts'
import { machineHub } from '../machines/index.ts'
import { getNav } from '../nav/store.ts'
import { getClient, getState, useApp } from '../state.ts'

/** A sandbox and the machine that keeps it; unset for this computer. */
export interface KeptSandbox extends SandboxListItem { machineId?: MachineId }

interface Listed {
  sandboxes: readonly KeptSandbox[]
  cost: SandboxesCostResult | null
  /** This computer answered, and what they cost is known: enough to show. */
  ready: boolean
  /** Every machine in reach answered once, or can't: enough to say that there is nothing. */
  loaded: boolean
  /** This computer couldn't list its own, or say what they all cost, and there is nothing older to show. */
  problem: Error | null
  costProblem: Error | null
}

/** What runs costs more by the minute; nobody watches it by the second. */
const AGAIN_MS = 60_000
/** Threads of an older machine change one after the other. */
const SETTLE_MS = 400

const COST = 'cost'

let state: Listed = { sandboxes: [], cost: null, ready: false, loaded: false, problem: null, costProblem: null }
const listeners = new Set<() => void>()
const emit = (patch: Partial<Listed>) => { state = { ...state, ...patch }; for (const listener of listeners) listener() }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

interface Source { machineId?: MachineId; client: KybernClient }
/** This computer first, then the others that can be reached now. */
function sources(): Source[] {
  const hub = machineHub()
  const live = new Set(liveMachines(hub).split(' '))
  const here = getClient()
  return [
    ...(here ? [{ client: here }] : []),
    ...hub.connections().flatMap(({ record }) => {
      if (record.machineId === hub.localMachineId || !live.has(record.machineId)) return []
      try { return [{ machineId: record.machineId, client: hub.clientFor(record.machineId) }] } catch (error) {
        if (isMachineAway(error)) return []
        throw error
      }
    }),
  ]
}

const listsThem = (client: KybernClient) => !!client.info?.features?.includes(SANDBOXES_LIST_FEATURE)
const threadOf = (id: string): Thread | undefined => getState().threads.find((thread) => thread.id === id) ?? getNav().children[id]

/** One machine's own sandboxes. */
export async function readOne({ client, machineId }: Source): Promise<KeptSandbox[]> {
  if (!client.info?.features?.includes(SANDBOXES_FEATURE)) return []
  const kept = (items: readonly SandboxListItem[]): KeptSandbox[] => items.map((item) => (machineId ? { ...item, machineId } : item))
  if (listsThem(client)) {
    const zone = personTimeZone()
    return kept((await client.call('sandboxes.list', zone ? { time_zone: zone } : {})).sandboxes)
  }
  const { threads } = await client.call('threads.list', { in_sandbox: true })
  const names = new Map(getState().projects.map((project) => [project.id, project.name]))
  return kept(sandboxesOfThreads(threads, threadOf, state.cost?.sandboxes).map((item) => ({ ...item, project_name: names.get(item.project_id) })))
}

/** The sandboxes as they are now, on every machine in reach. One that doesn't answer is left out. */
export async function readSandboxes(): Promise<KeptSandbox[]> {
  const read = await Promise.allSettled(sources().map(readOne))
  return sandboxesInOrder(read.flatMap((one) => (one.status === 'fulfilled' ? one.value : [])))
}

/** Reads one machine at a time in order: a change during a read is read after it, so an old answer never comes last. */
function follow(): () => void {
  let stopped = false
  const from = sources()
  const key = (source: Source) => source.machineId ?? ''
  const known = new Map(from.map((source) => [key(source), state.sandboxes.filter((item) => (item.machineId ?? '') === key(source))]))
  const waiting = new Set([...from.map(key), COST])
  let problem: Error | null = null
  const publish = () => { if (!stopped) emit({ sandboxes: sandboxesInOrder([...known.values()].flat()), problem, ready: state.ready || (!waiting.has('') && !waiting.has(COST)), loaded: state.loaded || !waiting.size }) }

  const costs = inOrder(async () => {
    // Any of the machines knows what they all cost.
    const client = from.find((source) => source.client.info?.features?.includes(SANDBOXES_FEATURE))?.client
    const zone = personTimeZone()
    try {
      const cost = await client?.call('sandboxes.cost', zone ? { time_zone: zone } : {})
      if (!stopped && cost) emit({ cost, costProblem: null })
    } catch (error) {
      // An amount that is a minute old is a better answer than none.
      if (!stopped && !state.cost) emit({ costProblem: asError(error) })
    }
    waiting.delete(COST)
    publish()
  })
  const reads = from.map((source) => inOrder(async () => {
    // What an older machine's sandboxes cost is only in the month's answer.
    if (!listsThem(source.client)) await costs()
    try {
      known.set(key(source), await readOne(source))
      if (!source.machineId) problem = null
    } catch (error) {
      // Rows that are a minute old are better than a card in their place.
      if (!source.machineId && !isMachineAway(error) && !known.get('')?.length) problem = asError(error)
    }
    waiting.delete(key(source))
    publish()
  }))
  const readAll = () => { for (const read of reads) void read(); void costs() }

  const offs = from.map((source, i) => source.client.onNotification(SANDBOXES_CHANGED_NOTIFICATION, () => { void reads[i]!(); void costs() }))
  // An older machine tells of its threads only.
  let settle: ReturnType<typeof setTimeout> | undefined
  const older = from.flatMap((source, i) => (listsThem(source.client) ? [] : [{ machineId: source.machineId, read: reads[i]! }]))
  if (older.length) offs.push(machineHub().onMachineEvent((machineId, event) => {
    const one = older.find((source) => source.machineId === machineId)
    if (!one || (event.kind !== 'thread_updated' && event.kind !== 'thread_created') || !event.thread.sandbox) return
    clearTimeout(settle)
    settle = setTimeout(() => void one.read(), SETTLE_MS)
  }))
  const timer = setInterval(readAll, AGAIN_MS)
  // A machine that is gone takes its sandboxes with it: nothing can be done with them now.
  if (state.ready) publish()
  readAll()
  return () => { stopped = true; clearInterval(timer); clearTimeout(settle); for (const off of offs) off() }
}

/** Runs `read` once at a time; a call during a run waits for one more, which sees everything that happened before it. */
export function inOrder(read: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null
  let next: Promise<void> | null = null
  const run = () => (running = read().finally(() => { running = null }))
  return () => {
    if (!running) return run()
    return (next ??= running.then(() => { next = null; return run() }))
  }
}

/** The list and the month, kept up to date while this is mounted. The last answer stays between two openings of the page. */
export function useSandboxList(): Listed & { again: () => void } {
  const reachable = useLiveMachines()
  const open = useApp((s) => s.status === 'open')
  const attempt = useSyncExternalStore(subscribe, () => tries)
  useEffect(() => (open ? follow() : undefined), [open, reachable, attempt])
  return { ...useSyncExternalStore(subscribe, () => state), again }
}
let tries = 0
const again = () => { tries++; emit({ problem: null }) }

/** The thread to name to a machine when it is about the sandbox itself: any of those in it. */
export const threadIn = (item: Pick<SandboxListItem, 'used_by'>): string | undefined => {
  for (const use of item.used_by) {
    if (use.inside) return use.thread_id
    if (use.agents?.length) return use.agents[0]
  }
  return undefined
}
