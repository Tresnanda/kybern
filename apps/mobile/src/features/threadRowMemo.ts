// When a thread row may skip a render. Every screen rebuilds its row context (`ThreadRowContext`) whenever any list
// changes: one thread's title, a status, a machine's activity. Comparing the context by identity re-rendered every
// mounted row on each of those changes, which is the work a fast fling competes with. A row compares what it shows
// instead: its thread, its project's name, its machine's name and reachability, whether it is selected, and whether
// its thread is working. Pure, so the tests can count it.
import type { Thread, ThreadActivitySummary } from "../../../../packages/kybern-client/src/types";
import type { ThreadRow } from "../state/threadList";
import type { ThreadMachine } from "../state/machineLists";

export interface RowContextView {
  variant: string;
  activeId?: string;
  projectName: (projectId: string) => string;
  machine?: (threadId: string) => ThreadMachine | undefined;
  activity?: readonly ThreadActivitySummary[];
}

export interface RowPropsView {
  row: ThreadRow;
  ctx: RowContextView;
  slim?: boolean;
}

export function sameThreadRow(
  a: RowPropsView,
  b: RowPropsView,
  working: (thread: Thread, activity: readonly ThreadActivitySummary[]) => boolean,
): boolean {
  const thread = a.row.thread;
  if (
    a.slim !== b.slim ||
    thread !== b.row.thread ||
    a.row.depth !== b.row.depth ||
    a.row.childCount !== b.row.childCount ||
    a.row.open !== b.row.open ||
    a.row.child !== b.row.child
  )
    return false;
  const x = a.ctx;
  const y = b.ctx;
  if (x === y) return true;
  if (x.variant !== y.variant || (x.activeId === thread.id) !== (y.activeId === thread.id)) return false;
  if (x.projectName(thread.project_id) !== y.projectName(thread.project_id)) return false;
  const m = x.machine?.(thread.id);
  const n = y.machine?.(thread.id);
  if (m?.machineId !== n?.machineId || m?.name !== n?.name || m?.offline !== n?.offline) return false;
  // Without its own activity the row reads the computer's, through its own subscription.
  if (!x.activity !== !y.activity) return false;
  if (x.activity && y.activity && x.activity !== y.activity && working(thread, x.activity) !== working(thread, y.activity)) return false;
  return true;
}
