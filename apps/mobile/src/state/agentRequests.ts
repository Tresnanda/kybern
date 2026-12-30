// Which thread an agent's request is answered in, and how the phone finds out. Pure, so the rules are tested without a device
// (tests/agent-requests.test.mjs); `surfaced.ts` holds the one copy the app uses.
import { parentOf, topmostThreadId, type SurfaceThread } from "../../../../packages/kybern-client/src/surfacedRequests.ts";
import type { ApprovalRequest, MachineId, Thread } from "../../../../packages/kybern-client/src/types.ts";

/** Deeper than any delegation goes. */
const MOST_LEVELS = 12;

export interface AgentThreads {
  find(id: string): Thread | undefined;
  /** Read the threads these requests need that nobody listed: an agent of an agent, or any agent when only its card is on screen. */
  read(approvals: readonly ApprovalRequest[]): void;
  clear(): void;
}

/**
 * The threads above the waiting requests. No list carries a delegated agent's thread, so those are read once each, from the
 * machine that holds them. One that couldn't be read is asked for again when the requests change.
 */
export function createAgentThreads(deps: {
  known: (id: string) => Thread | undefined;
  machineOf: (threadId: string) => MachineId | undefined;
  fetch: (id: string, machine: MachineId | undefined) => Promise<Thread>;
  changed: () => void;
}): AgentThreads {
  let read = new Map<string, Thread>();
  const reading = new Set<string>();
  const find = (id: string) => deps.known(id) ?? read.get(id);
  function readAbove(id: string, machine: MachineId | undefined) {
    let at: string | null = id;
    let on = machine;
    for (let level = 0; at && level < MOST_LEVELS; level++) {
      const thread = find(at);
      if (!thread) return start(at, on);
      // A child another machine started hangs under a thread over there.
      if (!thread.parent_thread_id) on = thread.origin?.machine_id ?? on;
      at = parentOf(thread);
    }
  }
  function start(id: string, machine: MachineId | undefined) {
    if (reading.has(id)) return;
    reading.add(id);
    const into = read;
    deps.fetch(id, machine).then(
      (thread) => {
        reading.delete(id);
        if (into !== read) return;
        read.set(id, thread);
        deps.changed();
        // The one above it may be unknown too.
        readAbove(id, machine);
      },
      () => {
        reading.delete(id);
      },
    );
  }
  return {
    find,
    read: (approvals) => approvals.forEach((approval) => readAbove(approval.thread_id, deps.machineOf(approval.thread_id))),
    clear() {
      read = new Map();
      reading.clear();
    },
  };
}

/** Where a request is answered: the thread the person started, and the agent that asks when it isn't that thread itself. */
export interface RequestPlace {
  /** The thread to open. */
  threadId: string;
  title: string;
  agent?: { id: string; title: string };
}

export function requestPlace(threadId: string, find: (id: string) => SurfaceThread | undefined): RequestPlace {
  const root = topmostThreadId(threadId, find);
  const above = find(root);
  const title = above ? above.title || "Untitled thread" : "Thread";
  if (root === threadId) return { threadId, title };
  return { threadId: root, title, agent: { id: threadId, title: find(threadId)?.title || "Untitled agent" } };
}
