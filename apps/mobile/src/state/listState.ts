// What the thread lists know beyond `threads.list`: which threads need the reader
// (unread finished turns, dismissed attention, waiting requests) and the delegated
// and subagent children nested under their parents. Rules are the desktop's,
// shared through `threadAttention.ts`, `subagents.ts` and `threadRows.ts`.
import { pendingOf, type AttentionSignals, type ThreadPending } from "../../../../packages/kybern-client/src/threadAttention";
import { isChildThread } from "../../../../packages/kybern-client/src/subagents";
import { IdleCompactionTurns } from "../../../../packages/kybern-client/src/compaction";
import { useSyncExternalStore } from "react";
import type { Thread, ThreadActivitySummary } from "./protocol";
import { EMPTY_PREFS, readPrefs, writePrefs, type ListPrefs } from "./prefs";
import {
  activeEnvironment,
  pairedClient,
  getState,
  isThreadOpen,
  machineHub,
  onEnvironmentReset,
  onSubscriptionReady,
  onThreadEvent,
  onThreadOpen,
  subscribeApp,
} from "./runtime";

type ListState = ListPrefs & {
  pending: Record<string, ThreadPending>;
  /** Delegated and subagent children by id (left out of `threads.list`). */
  children: Record<string, Thread>;
};

let state: ListState = { ...EMPTY_PREFS, pending: {}, children: {} };
let environmentId: string | null = null;
/** The activity `pending` was last built from: the computer's own, then each other machine's. */
let lastActivity: ThreadActivitySummary[] | null = null;
let lastRemote: readonly (readonly ThreadActivitySummary[] | undefined)[] = [];
const listeners = new Set<() => void>();
function publish(patch: Partial<ListState>) {
  state = { ...state, ...patch };
  listeners.forEach((fn) => fn());
  if (environmentId && ("unread" in patch || "attentionDismissals" in patch || "projectOrder" in patch || "olderOpen" in patch))
    writePrefs(environmentId, {
      unread: state.unread,
      attentionDismissals: state.attentionDismissals,
      projectOrder: state.projectOrder,
      olderOpen: state.olderOpen,
    });
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
const read = () => state;
export function useListState() {
  return useSyncExternalStore(subscribe, read, read);
}

/** The signals `threadAttention` reads. */
export function attentionSignals(s: ListState = state): AttentionSignals {
  return { unread: s.unread, attentionDismissals: s.attentionDismissals, pending: s.pending };
}

// The marks are the phone's, kept per paired computer (`activeEnvironment`), whichever machine answers: they load as
// soon as that computer is known, not when its event subscription opens. Waiting for the subscription left them empty
// whenever the computer was away (the phone reaching another machine of the network), so every failure the reader had
// dismissed counted again: "6 threads need you" with the Mac off, none with it on.
function hydrate() {
  const id = activeEnvironment()?.id ?? null;
  if (id === environmentId) return;
  environmentId = id;
  lastActivity = null;
  lastRemote = [];
  state = { ...(id ? readPrefs(id) : EMPTY_PREFS), pending: {}, children: {} };
  listeners.forEach((fn) => fn());
}

onEnvironmentReset(() => {
  environmentId = null;
  lastActivity = null;
  lastRemote = [];
  state = { ...EMPTY_PREFS, pending: {}, children: {} };
  listeners.forEach((fn) => fn());
});
onSubscriptionReady(hydrate);
subscribeApp(hydrate);
hydrate();

// ---- unread: a turn that completes while its thread isn't on screen ----

// Kybern's compactions of idle threads leave no unread mark: their notice row says it.
const idleCompactions = new IdleCompactionTurns();

/** A listed top-level thread: the computer's own, or one of another machine of the network. */
function listedThread(id: string): Thread | undefined {
  return getState().threads.find((t) => t.id === id) ?? machineHub().view().threads.all.find((entry) => entry.thread.id === id)?.thread;
}

onThreadEvent((event, machineId) => {
  if (idleCompactions.silent(event)) return;
  // Another machine's events (of its threads open on the phone) only mark unread; its children and lists are its own.
  if (machineId && event.kind !== "turn_completed") return;
  switch (event.kind) {
    case "turn_completed": {
      if (event.stop_reason !== "completed" || isThreadOpen(event.thread_id)) return;
      const thread = listedThread(event.thread_id);
      if (!thread || thread.parent_thread_id || state.unread[event.thread_id]) return;
      publish({ unread: { ...state.unread, [event.thread_id]: true } });
      return;
    }
    case "thread_created":
    case "thread_updated":
      if (isChildThread(event.thread)) upsertChild(event.thread);
      return;
    case "thread_archived":
      if (state.children[event.thread_id]) {
        const children = { ...state.children };
        delete children[event.thread_id];
        publish({ children });
      }
      return;
    case "runtime_task_started":
      if (event.task.kind === "agent") void loadChildren(event.thread_id);
      return;
  }
});

onThreadOpen((id) => {
  if (!state.unread[id]) return;
  const unread = { ...state.unread };
  delete unread[id];
  publish({ unread });
});

/** Wave every thread that asks for attention off (until something new happens on it). */
export function dismissAttention(threads: readonly Thread[]) {
  const attentionDismissals = { ...state.attentionDismissals };
  const unread = { ...state.unread };
  for (const thread of threads) {
    attentionDismissals[thread.id] = thread.last_seq;
    delete unread[thread.id];
  }
  publish({ unread, attentionDismissals });
}

export function markUnread(id: string) {
  publish({ unread: { ...state.unread, [id]: true } });
}
export function markRead(id: string) {
  if (!state.unread[id]) return;
  const unread = { ...state.unread };
  delete unread[id];
  publish({ unread });
}

// ---- waiting requests and children, from `threads.list` activity ----

// Every machine's: a thread's waiting request is read from the machine that holds it (its `threads.list` activity),
// so a delegated agent waiting on fedora counts whichever machine the phone is at.
function syncPending() {
  const activity = getState().activity;
  const hub = activeEnvironment() ? machineHub() : null;
  const primary = hub?.primaryMachineId;
  const remote = hub
    ? hub
        .view()
        .machines.filter((m) => m.machineId !== primary)
        .map((m) => hub.set.activityOf(m.machineId))
    : [];
  if (activity === lastActivity && remote.length === lastRemote.length && remote.every((a, i) => a === lastRemote[i])) return;
  const fresh = activity !== lastActivity;
  lastActivity = activity;
  lastRemote = remote;
  const pending: Record<string, ThreadPending> = {};
  for (const summary of activity) {
    const waiting = pendingOf(summary);
    if (waiting) pending[summary.thread_id] = waiting;
    // Delegated children are not runtime tasks of their parent: they count in `active_children`.
    if (fresh && (summary.active_agents > 0 || (summary.active_children ?? 0) > 0)) void loadChildren(summary.thread_id);
  }
  for (const list of remote)
    for (const summary of list ?? []) {
      if (pending[summary.thread_id]) continue;
      const waiting = pendingOf(summary);
      if (waiting) pending[summary.thread_id] = waiting;
    }
  if (JSON.stringify(pending) !== JSON.stringify(state.pending)) publish({ pending });
}
subscribeApp(syncPending);
let hubWatched = false;
subscribeApp(() => {
  if (hubWatched || !activeEnvironment()) return;
  hubWatched = true;
  machineHub().subscribe(syncPending);
});

function upsertChild(thread: Thread) {
  const current = state.children[thread.id];
  if (thread.status === "archived") {
    if (!current) return;
    const children = { ...state.children };
    delete children[thread.id];
    publish({ children });
    return;
  }
  if (current && current.last_seq > thread.last_seq) return;
  publish({ children: { ...state.children, [thread.id]: thread } });
}

const childLoads = new Map<string, Promise<void>>();
/** A parent's subagent and delegated children. Live changes then arrive as events. */
function loadChildren(parentId: string): Promise<void> {
  const existing = childLoads.get(parentId);
  if (existing) return existing;
  // The activity read here is the paired computer's own (`threads.list` of its connection): its children are there.
  const client = pairedClient();
  if (!client) return Promise.resolve();
  const request = client
    .call("threads.list", { parent_thread_id: parentId })
    .then((result) => {
      if (pairedClient() !== client) return;
      const children = { ...state.children };
      let changed = false;
      for (const thread of result.threads) {
        if (!isChildThread(thread) || thread.status === "archived") continue;
        const current = children[thread.id];
        if (current && current.last_seq >= thread.last_seq) continue;
        children[thread.id] = thread;
        changed = true;
      }
      if (changed) publish({ children });
    })
    .catch(() => {})
    .finally(() => childLoads.delete(parentId));
  childLoads.set(parentId, request);
  return request;
}

// ---- project order (P2-14) ----

export function setProjectOrder(projectOrder: string[]) {
  publish({ projectOrder });
}

// ---- a project's Older group: folded unless the reader opened it (kept across launches) ----

export function setOlderOpen(projectId: string, open: boolean) {
  if (!!state.olderOpen[projectId] === open) return;
  const olderOpen = { ...state.olderOpen };
  if (open) olderOpen[projectId] = true;
  else delete olderOpen[projectId];
  publish({ olderOpen });
}
