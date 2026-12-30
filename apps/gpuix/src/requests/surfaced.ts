// A delegated agent's requests, answered in the thread the person started (`packages/kybern-client/src/surfacedRequests.ts`).
//
// Every request that waits on the person is kept here, per machine: `approvals.list` when a daemon connects, then the
// events that raise, answer or end one. The open thread's request stack shows its agents' requests after its own, one at a
// time, as the same cards answered on the agent's own thread (`transcript/Requests.tsx`). "Needs input" in the agents list
// and in the tray, and a delegated agent's notification, bring that agent's card up first (`summonAgentRequest`).
import { useMemo, useSyncExternalStore } from 'react'
import { PendingRequestBook, surfacedRequests, type PendingEntry, type SurfaceThread, type SurfacedRequest } from '../../../../packages/kybern-client/src/surfacedRequests.ts'
import type { ApprovalRequest, MachineId, Thread, ThreadEvent, ThreadId } from '../../../../packages/kybern-client/src/types.ts'
import { machineHub } from '../machines/index.ts'
import { onLiveEvent } from '../nav/live.ts'
import { getNav, useNav } from '../nav/store.ts'
import { localClient, getState, useApp } from '../state.ts'

const LOCAL = ''
/** Machines whose daemon answers now. */
const LIVE = new Set(['online', 'relaying', 'needs-update'])
/** The books by machine: `LOCAL` for the one the person is at. */
const books = new Map<string, PendingRequestBook>()
/** Threads nobody listed yet (an agent of an agent at startup), read once with `threads.get`. */
const fetched = new Map<string, Thread>()
const fetching = new Set<string>()
/** The agent whose card goes first, by the thread whose stack shows it. */
const summoned = new Map<ThreadId, ThreadId>()
let version = 0
const listeners = new Set<() => void>()
const emit = () => { version++; for (const listener of listeners) listener() }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

const bookOf = (machine: string) => {
  let book = books.get(machine)
  if (!book) books.set(machine, (book = new PendingRequestBook()))
  return book
}
const key = (machine: string, id: string) => `${machine}/${id}`

function apply(machine: string, event: ThreadEvent) {
  if (bookOf(machine).apply(event)) emit()
}

function load(machine: string, call: () => Promise<{ approvals: ApprovalRequest[] }> | undefined) {
  void call()?.then(({ approvals }) => { bookOf(machine).reset(approvals); emit() }, () => { /* the next connect reads again */ })
}

// The local daemon on purpose: every machine is followed, each through its own connection.
let owner: ReturnType<typeof localClient> = null
let stops: (() => void)[] = []

/** Follow every daemon's requests. Called by the app shell after `startLive()`, again on every new client. */
export function startSurfacedRequests() {
  const client = localClient()
  if (!client || owner === client) return
  for (const stop of stops) stop()
  owner = client
  books.clear()
  fetched.clear()
  emit()
  const loadLocal = () => load(LOCAL, () => client.call('approvals.list', {}))
  const loaded = new Set<MachineId>()
  // Other machines: their own lists, read when they come up, then their event streams.
  const syncMachines = () => {
    const hub = machineHub()
    const live = new Set<MachineId>()
    // Until the window knows which machine it is at, every connection could be this one, whose requests `LOCAL` holds.
    const local = hub.localMachineId
    for (const connection of local ? hub.connections() : []) {
      const id = connection.record.machineId
      if (id === local || !LIVE.has(connection.status)) continue
      live.add(id)
      if (loaded.has(id)) continue
      loaded.add(id)
      load(id, () => { try { return hub.clientFor(id).call('approvals.list', {}) } catch { loaded.delete(id); return undefined } })
    }
    for (const id of loaded) if (!live.has(id)) { loaded.delete(id); if (books.delete(id)) emit() }
  }
  stops = [
    client.onStatus((status) => { if (status === 'open') loadLocal() }),
    onLiveEvent((event) => apply(LOCAL, event)),
    machineHub().onMachineEvent((machineId, event) => apply(machineId, event)),
    machineHub().onMachinesChanged(syncMachines),
  ]
  if (client.status === 'open') loadLocal()
  syncMachines()
}

/** A thread this window knows, top-level or a child, with its machine. */
function knownThread(id: ThreadId, machine?: MachineId): (SurfaceThread & { machineId?: MachineId }) | undefined {
  const listed = getState().threads.find((thread) => thread.id === id && (!machine || thread.machineId === machine))
  if (listed) return listed
  const child = getNav().children[id] as (Thread & { machineId?: MachineId }) | undefined
  if (child && (!machine || !child.machineId || child.machineId === machine)) return child
  return fetched.get(key(machine ?? LOCAL, id))
}

/** Read a thread nobody listed, so its request can find the thread it works for. */
function fetchThread(id: ThreadId, machine: string) {
  const at = key(machine, id)
  if (fetching.has(at) || fetched.has(at)) return
  fetching.add(at)
  let client
  try { client = machine ? machineHub().clientFor(machine) : localClient() } catch { client = null }
  if (!client) { fetching.delete(at); return }
  void client.call('threads.get', { thread_id: id, transcript_limit: 1, include_tool_output: false }).then(({ thread }) => {
    fetched.set(at, machine ? { ...thread, machineId: machine } as Thread : thread)
    emit()
  }, () => { /* gone meanwhile */ }).finally(() => fetching.delete(at))
}

function entries(): PendingEntry[] {
  const all: PendingEntry[] = []
  for (const [machine, book] of books) for (const approval of book.list()) all.push(machine ? { approval, machineId: machine } : { approval })
  return all
}

/** The agent `agentId`'s card goes first in `rootId`'s stack; its thread stays where it is. */
export function summonAgentRequest(rootId: ThreadId, agentId: ThreadId) {
  if (summoned.get(rootId) === agentId) return
  summoned.set(rootId, agentId)
  emit()
}

let tappedInside = false
/** "Needs input" tapped inside a row that opens the agent's thread: the card comes up in `rootId` instead. Handlers of the
 *  element on top run first, so the row's own handler sees `summonedByTap()` in the same dispatch and stays put. */
export function summonFromRow(rootId: ThreadId, agentId: ThreadId) {
  tappedInside = true
  setTimeout(() => { tappedInside = false }, 0)
  summonAgentRequest(rootId, agentId)
}
export const summonedByTap = () => tappedInside

function computeSurfaced(rootId: ThreadId): SurfacedRequest[] {
  const all = entries()
  const lookup = (id: string, machine?: string) => knownThread(id, machine)
  // An agent of an agent this window has not seen yet: read it, and its chain up, once.
  for (const { approval, machineId } of all) {
    let id: string | null | undefined = approval.thread_id
    for (let level = 0; id && level < 8; level++) {
      const thread: SurfaceThread | undefined = lookup(id, machineId)
      if (!thread) { if (approval.thread_id !== rootId) fetchThread(id, machineId ?? LOCAL); break }
      id = thread.parent_thread_id
    }
  }
  return surfacedRequests(rootId, all, lookup, summoned.get(rootId))
}

/** The requests of `rootId`'s delegated agents, in the order its stack shows them. */
export function useSurfacedRequests(rootId: ThreadId | null): SurfacedRequest[] {
  const at = useSyncExternalStore(subscribe, () => version)
  const children = useNav((s) => s.children)
  const threads = useApp((s) => s.threads)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => (rootId ? computeSurfaced(rootId) : []), [rootId, at, children, threads])
}

/** When the agent began to wait on the person: its oldest open request, or null. Its clock stops there. */
export function useWaitingSince(agentId: ThreadId | undefined): number | null {
  const at = useSyncExternalStore(subscribe, () => version)
  return useMemo(() => {
    if (!agentId) return null
    let oldest: number | null = null
    for (const book of books.values()) for (const approval of book.list()) {
      if (approval.thread_id !== agentId) continue
      const time = Date.parse(approval.created_at)
      if (Number.isFinite(time) && (oldest === null || time < oldest)) oldest = time
    }
    return oldest
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId, at])
}

/** The thread and machine of a request shown away from its own thread, for answering it there. */
export function surfacedApproval(id: string): { threadId: ThreadId; machineId?: MachineId } | undefined {
  for (const [machine, book] of books) {
    const approval = book.get(id)
    if (approval) return { threadId: approval.thread_id, ...(machine ? { machineId: machine } : {}) }
  }
}

/** Tests and fixtures: put requests in the book of the machine the person is at. */
export function setSurfacedForTest(approvals: readonly ApprovalRequest[], threads: readonly Thread[] = []) {
  bookOf(LOCAL).reset(approvals)
  for (const thread of threads) fetched.set(key(LOCAL, thread.id), thread)
  emit()
}
