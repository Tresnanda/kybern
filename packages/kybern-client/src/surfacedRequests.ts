// A delegated agent's requests, answered in the thread the person started (the topmost one), not only inside the agent's
// own thread. Pure rules over plain records, so the desktop and the phone surface the same requests in the same order.
//
// This is for the person only: a request shows in the main thread as the same card, answered with the same RPC on the
// agent's own thread. Nothing here hands a parent agent any new power (`child_questions.rs`).
import { isRemoteChildThread } from "./subagents.ts";
import type { ApprovalRequest, DelegationInfo, Origin, SubagentInfo, ThreadEvent } from "./types.ts";

/** The slice of a thread these rules read. */
export interface SurfaceThread {
  id: string;
  title?: string;
  status?: string;
  parent_thread_id?: string | null;
  origin?: Origin | null;
  delegation?: DelegationInfo | null;
  subagent?: SubagentInfo | null;
}

/** Where a thread hangs: its parent here, or for a child another machine delegated, the thread that delegated it. */
export function parentOf(thread: SurfaceThread): string | null {
  if (thread.parent_thread_id) return thread.parent_thread_id;
  return isRemoteChildThread(thread) ? thread.origin!.thread_id ?? null : null;
}

/** Deeper than any delegation goes (the daemon stops at depth 4); a loop in bad data ends here too. */
const MOST_LEVELS = 12;

/**
 * The thread the person started that `threadId` works for: its topmost known ancestor, or itself. An ancestor that is not
 * known stops the walk at the last one that is.
 */
export function topmostThreadId(threadId: string, lookup: (id: string) => SurfaceThread | undefined): string {
  let id = threadId;
  for (let level = 0; level < MOST_LEVELS; level++) {
    const thread = lookup(id);
    const parent = thread ? parentOf(thread) : null;
    if (!parent || !lookup(parent)) return id;
    id = parent;
  }
  return id;
}

/** Whether `threadId` is a delegated agent working (at any depth) for `rootId`. */
export function worksFor(threadId: string, rootId: string, lookup: (id: string) => SurfaceThread | undefined): boolean {
  let id = threadId;
  for (let level = 0; level < MOST_LEVELS; level++) {
    const thread = lookup(id);
    if (!thread || thread.status === "archived") return false;
    const parent = parentOf(thread);
    if (!parent) return false;
    if (parent === rootId) return true;
    id = parent;
  }
  return false;
}

/** A pending request, with the machine whose daemon holds it (absent: the one the person is at). */
export interface PendingEntry {
  approval: ApprovalRequest;
  machineId?: string;
}

/** A delegated agent's request shown in the main thread, with the agent it belongs to. */
export interface SurfacedRequest {
  approval: ApprovalRequest;
  machineId?: string;
  /** The agent that asked; its title says whose card it is, and opens its thread. */
  owner: SurfaceThread;
}

/**
 * The requests of `rootId`'s delegated agents, at any depth, that the main thread shows: oldest first, so they wait in the
 * order they were asked, with the agent the person asked for (`summoned`, from "Needs input" in the agents list) first.
 * The main thread's own requests are not among them: they come before all of these.
 */
export function surfacedRequests(
  rootId: string,
  entries: Iterable<PendingEntry>,
  lookup: (id: string, machineId?: string) => SurfaceThread | undefined,
  summoned?: string | null,
): SurfacedRequest[] {
  const found: SurfacedRequest[] = [];
  for (const entry of entries) {
    const { approval, machineId } = entry;
    if (approval.thread_id === rootId) continue;
    const at = (id: string) => lookup(id, machineId) ?? lookup(id);
    const owner = at(approval.thread_id);
    // Provider subagents are read-only threads; their harness asks in the parent's session.
    if (!owner || owner.subagent || !worksFor(approval.thread_id, rootId, at)) continue;
    found.push({ approval, owner, ...(machineId ? { machineId } : {}) });
  }
  const rank = (request: SurfacedRequest) => (summoned && request.owner.id === summoned ? 0 : 1);
  return found.sort((a, b) => rank(a) - rank(b) || a.approval.created_at.localeCompare(b.approval.created_at) || a.approval.id.localeCompare(b.approval.id));
}

/**
 * Every request that waits on the person, kept from `approvals.list` and the events that follow it: raised, answered
 * anywhere, or gone with its thread. `apply` says whether anything changed, so a client publishes only real changes.
 */
export class PendingRequestBook {
  private readonly byId = new Map<string, ApprovalRequest>();
  private cached: ApprovalRequest[] | null = null;

  /** What `approvals.list` said: the whole set, replacing what was kept. */
  reset(approvals: readonly ApprovalRequest[]): void {
    this.byId.clear();
    for (const approval of approvals) this.byId.set(approval.id, approval);
    this.cached = null;
  }

  apply(event: ThreadEvent): boolean {
    switch (event.kind) {
      case "approval_requested":
      case "user_input_requested":
        if (this.byId.get(event.approval.id) === event.approval) return false;
        this.byId.set(event.approval.id, event.approval);
        break;
      case "approval_resolved":
        if (!this.byId.delete(event.approval_id)) return false;
        break;
      case "thread_archived":
        if (!this.dropThread(event.thread_id)) return false;
        break;
      case "thread_updated":
        if (event.thread.status !== "archived" || !this.dropThread(event.thread.id)) return false;
        break;
      default:
        return false;
    }
    this.cached = null;
    return true;
  }

  /** Forget the requests of a thread that went away. */
  dropThread(threadId: string): boolean {
    let dropped = false;
    for (const [id, approval] of this.byId) {
      if (approval.thread_id === threadId) {
        this.byId.delete(id);
        dropped = true;
      }
    }
    if (dropped) this.cached = null;
    return dropped;
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  get(id: string): ApprovalRequest | undefined {
    return this.byId.get(id);
  }

  /** The same array until something changes. */
  list(): readonly ApprovalRequest[] {
    return (this.cached ??= [...this.byId.values()]);
  }
}

/** "3 need input" for the agents list header while some wait. */
export function needInputLabel(count: number): string {
  return `${count} ${count === 1 ? "needs" : "need"} input`;
}
