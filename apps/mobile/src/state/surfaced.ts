// A delegated agent's requests, answered in the thread the person started, as on the desktop
// (`packages/kybern-client/src/surfacedRequests.ts`). The app already keeps every machine's waiting requests (`approvals`);
// this finds the ones of the open thread's agents, at any depth, and which agent the person asked for first.
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { surfacedRequests, type SurfaceThread, type SurfacedRequest } from "../../../../packages/kybern-client/src/surfacedRequests";
import type { Thread } from "./protocol";
import { rpc, useApp } from "./runtime";

/** The agent whose card goes first, by the thread that shows it. */
const summoned = new Map<string, string>();
const listeners = new Set<() => void>();
let version = 0;
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** "Needs input" on an agent's row: its card comes up first in `rootId`, the thread the row is in. */
export function summonAgentRequest(rootId: string, agentId: string) {
  if (summoned.get(rootId) === agentId) return;
  summoned.set(rootId, agentId);
  version++;
  for (const listener of listeners) listener();
}

/** Threads nobody listed (an agent of an agent), read once for the session. */
const fetched = new Map<string, Thread | null>();

/** The requests of `rootId`'s delegated agents, the summoned agent's first, then oldest first. */
export function useSurfacedRequests(rootId: string, children: readonly Thread[]): SurfacedRequest[] {
  const app = useApp();
  const at = useSyncExternalStore(subscribe, () => version);
  const [reads, setReads] = useState(0);
  const lookup = useMemo(() => {
    const known = new Map<string, SurfaceThread>();
    for (const thread of app.threads) known.set(thread.id, thread);
    for (const thread of children) known.set(thread.id, thread);
    return (id: string) => known.get(id) ?? fetched.get(id) ?? undefined;
  }, [app.threads, children, reads]);
  // Requests of threads this screen doesn't know yet, and the threads above them.
  const missing = useMemo(() => {
    const ids = new Set<string>();
    for (const approval of app.approvals) {
      let id: string | null | undefined = approval.thread_id;
      for (let level = 0; id && level < 8; level++) {
        const thread = lookup(id);
        if (!thread) {
          if (!fetched.has(id)) ids.add(id);
          break;
        }
        id = thread.parent_thread_id;
      }
    }
    return [...ids].sort().join(" ");
  }, [app.approvals, lookup]);
  useEffect(() => {
    if (!missing) return;
    let alive = true;
    for (const id of missing.split(" ")) {
      fetched.set(id, null);
      rpc("threads.get", { thread_id: id, transcript_limit: 1, include_tool_output: false }).then(
        ({ thread }) => {
          fetched.set(id, thread);
          if (alive) setReads((n) => n + 1);
        },
        () => {
          /* gone meanwhile */
        },
      );
    }
    return () => {
      alive = false;
    };
  }, [missing]);
  return useMemo(
    () => surfacedRequests(rootId, app.approvals.map((approval) => ({ approval })), lookup, summoned.get(rootId)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rootId, app.approvals, lookup, at],
  );
}
