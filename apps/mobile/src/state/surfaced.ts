// A delegated agent's requests, answered in the thread the person started, as on the desktop
// (`packages/kybern-client/src/surfacedRequests.ts`). The app already keeps every machine's waiting requests (`approvals`);
// this finds the ones of the open thread's agents, at any depth, and which agent the person asked for first.
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { surfacedRequests, threadWaits, type SurfacedRequest, type ThreadWait } from "../../../../packages/kybern-client/src/surfacedRequests";
import { createAgentThreads } from "./agentRequests";
import type { Thread } from "./protocol";
import { knownThread, onEnvironmentReset, rpc, threadMachine, useApp } from "./runtime";

/** The agent whose card goes first, by the thread that shows it. */
const summoned = new Map<string, string>();
/** The threads whose summoned card still has to be brought into view. */
const reveals = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;
const changed = () => {
  version++;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const useVersion = () => useSyncExternalStore(subscribe, () => version);

/** The agent's card comes up first in `rootId`, the thread it works for, and into view there. */
export function summonAgentRequest(rootId: string, agentId: string) {
  summoned.set(rootId, agentId);
  reveals.add(rootId);
  changed();
}

/** Whether `rootId` still has to bring its summoned card into view; it changes when one is summoned. */
export function useSummonedCard(rootId: string): string | null {
  useVersion();
  return reveals.has(rootId) ? (summoned.get(rootId) ?? null) : null;
}
/** The card is being brought into view; false when that was done already. */
export function takeReveal(rootId: string): boolean {
  const waited = reveals.delete(rootId);
  if (waited) changed();
  return waited;
}

const threads = createAgentThreads({
  known: knownThread,
  machineOf: threadMachine,
  fetch: async (id, machine) => (await rpc("threads.get", { thread_id: id, transcript_limit: 1, include_tool_output: false }, machine)).thread,
  changed,
});
onEnvironmentReset(() => {
  threads.clear();
  summoned.clear();
  reveals.clear();
});

/** Every thread above the waiting requests, as far as it is known; asks for the others. */
export function useAgentThreads(): (id: string) => Thread | undefined {
  const { approvals, threads: listed } = useApp();
  const at = useVersion();
  useEffect(() => threads.read(approvals), [approvals]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => (id: string) => threads.find(id), [listed, at]);
}

/** The requests of `rootId`'s delegated agents, the summoned agent's first, then oldest first. */
export function useSurfacedRequests(rootId: string, children: readonly Thread[]): SurfacedRequest[] {
  const { approvals } = useApp();
  const find = useAgentThreads();
  const at = useVersion();
  // A card answered before it came into view is not waited for: the agent's next one must not move the page.
  useEffect(() => {
    const agent = summoned.get(rootId);
    if (reveals.has(rootId) && !approvals.some((approval) => approval.thread_id === agent)) reveals.delete(rootId);
  }, [rootId, approvals]);
  return useMemo(
    () => {
      const own = new Map(children.map((thread) => [thread.id, thread]));
      return surfacedRequests(rootId, approvals.map((approval) => ({ approval })), (id) => own.get(id) ?? find(id), summoned.get(rootId));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rootId, approvals, children, find, at],
  );
}

/** What each thread waits on the person for, and since when, from every machine's open requests. */
export function useThreadWaits(): ReadonlyMap<string, ThreadWait> {
  const { approvals } = useApp();
  return useMemo(() => threadWaits(approvals), [approvals]);
}
