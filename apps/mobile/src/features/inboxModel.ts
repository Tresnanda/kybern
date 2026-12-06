// The thread inbox, after T3 Code's thread list (apps/mobile-nitro HomeScreen,
// packages/client-runtime threadList/threadListV2): one flat list of shelves,
// not a section per project.
//
//   Pinned            full rows, newest first
//   (active)          full rows, newest first: everything not pinned, working or older
//   Working  n  ›     a shelf that folds; threads whose agent runs and needs nothing
//   Older    n  ⌄     slim rows (T3's Settled): 10, then "Show 25 more"
//
// A thread that needs the reader (a request, a failure, unread) never hides in
// Working or Older. A search or the archive is one flat list across shelves.
// Pure, so it runs in tests; the screens pass what "working" means.
import type { AttentionSignals } from "../../../../packages/kybern-client/src/threadAttention.ts";
import { attentionKind } from "../../../../packages/kybern-client/src/threadAttention.ts";
import { inOlder } from "../../../../packages/kybern-client/src/older.ts";
import type { Thread } from "../../../../packages/kybern-client/src/types.ts";
import { threadRows, type ThreadRow } from "../state/threadList.ts";

export type Shelf = "pinned" | "working" | "older";

export type InboxItem =
  | { kind: "header"; key: string; shelf: Shelf; title: string; count: number; open?: boolean }
  | { kind: "row"; key: string; row: ThreadRow; slim: boolean }
  /** "Show 25 more": the next page of a shelf, or of the computer's unlisted older threads (`load`). */
  | { kind: "more"; key: string; remaining: number; next: number; load: boolean };

/** Older rows (and search or archive matches) before the first "Show more". */
export const INBOX_FIRST_PAGE = 10;
/** Search and archive matches mounted before the first "Show more". */
export const INBOX_FILTERED_FIRST_PAGE = 30;
/** Rows each "Show more" adds. */
export const INBOX_PAGE = 25;

const window = (total: number, pages: number, first: number) => {
  const shown = Math.min(total, first + Math.max(0, pages) * INBOX_PAGE);
  return { shown, remaining: total - shown };
};

/** Which shelf a live, top-level thread sits on; null is the active list. */
export function shelfOf(thread: Thread, signals: AttentionSignals, isWorking: (thread: Thread) => boolean): Shelf | null {
  if (thread.pinned) return "pinned";
  if (inOlder(thread, signals)) return "older";
  const needsReader = attentionKind(thread, signals) !== null || thread.status === "awaiting-approval" || !!signals.pending?.[thread.id];
  if (!needsReader && isWorking(thread)) return "working";
  return null;
}

export function inboxItems({
  threads,
  children,
  expanded,
  signals,
  isWorking,
  flat,
  open,
  pages,
  omitted,
  now,
  activeId,
}: {
  /** Top-level threads that pass the screen's filters, newest first (`filterThreads`). */
  threads: readonly Thread[];
  /** Helper and delegated threads that may nest under a shown thread. */
  children: readonly Thread[];
  expanded: Readonly<Record<string, boolean>>;
  signals: AttentionSignals;
  isWorking: (thread: Thread) => boolean;
  /** A search or the archive: one list, no shelves, no nesting. */
  flat: boolean;
  /** Which folding shelves are open. */
  open: { working: boolean; older: boolean };
  /** "Show more" taps: `older`, or `flat` for a search or the archive. */
  pages: { older: number; flat: number };
  /** Threads the computers have not listed yet (the oldest); "Show more" pages them in. */
  omitted: number;
  now: number;
  activeId?: string;
}): InboxItem[] {
  const rows = (list: readonly Thread[], slim = false) =>
    threadRows(list, flat ? [] : children, expanded, { now, activeId }).map<InboxItem>((row) => ({
      kind: "row",
      key: row.thread.id,
      row,
      slim: slim && row.depth === 0,
    }));
  const more = (key: string, remaining: number, load: boolean): InboxItem[] =>
    remaining > 0 ? [{ kind: "more", key, remaining, next: Math.min(remaining, INBOX_PAGE), load }] : [];

  if (flat) {
    const { shown, remaining } = window(threads.length, pages.flat, INBOX_FILTERED_FIRST_PAGE);
    return [...rows(threads.slice(0, shown)), ...more("more:flat", remaining, false)];
  }

  const pinned: Thread[] = [];
  const active: Thread[] = [];
  const working: Thread[] = [];
  const older: Thread[] = [];
  for (const thread of threads) {
    const shelf = shelfOf(thread, signals, isWorking);
    (shelf === "pinned" ? pinned : shelf === "working" ? working : shelf === "older" ? older : active).push(thread);
  }
  // The selected thread is never folded away.
  const workingOpen = open.working || working.some((t) => t.id === activeId);
  const olderOpen = open.older || older.some((t) => t.id === activeId);

  const out: InboxItem[] = [];
  if (pinned.length) out.push({ kind: "header", key: "h:pinned", shelf: "pinned", title: "Pinned", count: pinned.length }, ...rows(pinned));
  out.push(...rows(active));
  if (working.length) {
    out.push({ kind: "header", key: "h:working", shelf: "working", title: "Working", count: working.length, open: workingOpen });
    if (workingOpen) out.push(...rows(working));
  }
  if (older.length) {
    out.push({ kind: "header", key: "h:older", shelf: "older", title: "Older", count: older.length, open: olderOpen });
    if (olderOpen) {
      const { shown, remaining } = window(older.length, pages.older, INBOX_FIRST_PAGE);
      out.push(...rows(older.slice(0, shown), true));
      // The computers' unlisted threads are the oldest: they page in after the listed ones.
      out.push(...more("more:older", remaining + omitted, remaining === 0));
    }
  } else out.push(...more("more:load", omitted, true));
  return out;
}
