// The thread inbox: the Threads screen, the iPad sidebar and Home's "Pick up a thread" share this order. One flat
// list of shelves, not a section per project:
//
//   📌 Pinned 2        full rows, newest first; only when something is pinned
//   ⚡ Running 3       agents at work, newest first; never folded
//   ✋ Needs you 4     approval, input, failed, then finished-not-yet-seen; most urgent first, then newest
//   🕘 Recent 57       everything else, newest first: full rows, then slim rows, then "Show 25 more"
//
// After T3 Code's thread list, with one approved difference: T3 folds its Working shelf; the owner wants running
// agents first and open. No segmented control: a segment would hide threads that need the reader behind a tab.
// A search or the archive is one flat list across shelves. Pure, so it runs in tests; the screens pass what
// "working" means.
import type { AttentionSignals } from "../../../../packages/kybern-client/src/threadAttention.ts";
import { attentionKind, pendingBadge } from "../../../../packages/kybern-client/src/threadAttention.ts";
import { inOlder } from "../../../../packages/kybern-client/src/older.ts";
import type { Thread } from "../../../../packages/kybern-client/src/types.ts";
import { threadRows, type ThreadRow } from "../state/threadList.ts";

export type Shelf = "pinned" | "running" | "attention" | "recent";

/** What a row's dot and label say, in T3 Code's order of urgency. */
export type RowStatus = "approval" | "input" | "working" | "failed" | "done";

/** The short label beside the dot. */
export const STATUS_LABEL: Record<RowStatus, string> = {
  approval: "Approval",
  input: "Needs input",
  working: "Working",
  failed: "Failed",
  done: "Done",
};

/** What a screen reader says for the status (T3 Code's longer wording). */
export const STATUS_SPOKEN: Record<RowStatus, string> = {
  approval: "Pending approval",
  input: "Awaiting input",
  working: "Working",
  failed: "Failed",
  done: "Completed, unread",
};

/** Lower is more urgent: approval, input, working, failed, unread. */
export const STATUS_RANK: Record<RowStatus, number> = { approval: 0, input: 1, working: 2, failed: 3, done: 4 };

/** Each shelf's heading and its 12 pt glyph. */
export const SHELF: Record<Shelf, { title: string; icon: "pin" | "bolt" | "hand.raised" | "clock" }> = {
  pinned: { title: "Pinned", icon: "pin" },
  running: { title: "Running", icon: "bolt" },
  attention: { title: "Needs you", icon: "hand.raised" },
  recent: { title: "Recent", icon: "clock" },
};

export type InboxItem =
  | { kind: "header"; key: string; shelf: Shelf; title: string; icon: (typeof SHELF)[Shelf]["icon"]; count: number; first: boolean }
  | { kind: "row"; key: string; row: ThreadRow; slim: boolean }
  /** "Show 25 more": the next page of Recent, or of the computer's unlisted older threads (`load`). */
  | { kind: "more"; key: string; remaining: number; next: number; load: boolean };

/** Recent's full rows before they turn slim. */
export const RECENT_FULL = 8;
/** Recent rows mounted before the first "Show more". */
export const INBOX_FIRST_PAGE = 20;
/** Search and archive matches mounted before the first "Show more". */
export const INBOX_FILTERED_FIRST_PAGE = 30;
/** Rows each "Show more" adds. */
export const INBOX_PAGE = 25;

const window = (total: number, pages: number, first: number) => {
  const shown = Math.min(total, first + Math.max(0, pages) * INBOX_PAGE);
  return { shown, remaining: total - shown };
};

/**
 * A top-level thread's status, most urgent first: a waiting request (a question is input, anything else approval),
 * the agent at work, a failed turn the reader has not waved off, a finished turn not yet seen. Null shows the time.
 */
export function rowStatus(thread: Thread, signals: AttentionSignals, working: boolean): RowStatus | null {
  if (thread.status === "archived") return null;
  const badge = pendingBadge(thread.status, signals.pending?.[thread.id]);
  const kind = attentionKind(thread, signals);
  if (kind === "blocked" || thread.status === "awaiting-approval" || badge) return badge === "Needs input" ? "input" : "approval";
  if (working) return "working";
  if (kind === "failed") return "failed";
  if (signals.unread?.[thread.id]) return "done";
  return null;
}

/** Which shelf a live, top-level thread sits on. */
export function shelfOf(thread: Thread, signals: AttentionSignals, isWorking: (thread: Thread) => boolean): Shelf {
  if (thread.pinned) return "pinned";
  const status = rowStatus(thread, signals, isWorking(thread));
  if (status === "working") return "running";
  if (status) return "attention";
  return "recent";
}

/** Threads by shelf, each in inbox order. `threads` come newest first. */
export function shelve(threads: readonly Thread[], signals: AttentionSignals, isWorking: (thread: Thread) => boolean) {
  const out: Record<Shelf, Thread[]> = { pinned: [], running: [], attention: [], recent: [] };
  const rank = new Map<string, number>();
  for (const thread of threads) {
    const shelf = shelfOf(thread, signals, isWorking);
    out[shelf].push(thread);
    if (shelf === "attention") rank.set(thread.id, STATUS_RANK[rowStatus(thread, signals, false)!]);
  }
  // Stable: the same urgency keeps newest first.
  out.attention.sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
  return out;
}

/** Every thread in inbox order (Home's "Pick up a thread" takes the first). */
export function inboxOrder(threads: readonly Thread[], signals: AttentionSignals, isWorking: (thread: Thread) => boolean): Thread[] {
  const s = shelve(threads, signals, isWorking);
  return [...s.pinned, ...s.running, ...s.attention, ...s.recent];
}

export function inboxItems({
  threads,
  children,
  expanded,
  signals,
  isWorking,
  flat,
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
  /** "Show more" taps: `recent`, or `flat` for a search or the archive. */
  pages: { recent: number; flat: number };
  /** Threads the computers have not listed yet (the oldest); "Show more" pages them in. */
  omitted: number;
  now: number;
  activeId?: string;
}): InboxItem[] {
  const rows = (list: readonly Thread[], slim: (thread: Thread) => boolean = () => false) =>
    threadRows(list, flat ? [] : children, expanded, { now, activeId }).map<InboxItem>((row) => ({
      kind: "row",
      key: row.thread.id,
      row,
      slim: row.depth === 0 && slim(row.thread),
    }));
  const more = (key: string, remaining: number, load: boolean): InboxItem[] =>
    remaining > 0 ? [{ kind: "more", key, remaining, next: Math.min(remaining, INBOX_PAGE), load }] : [];

  if (flat) {
    const { shown, remaining } = window(threads.length, pages.flat, INBOX_FILTERED_FIRST_PAGE);
    return [...rows(threads.slice(0, shown)), ...more("more:flat", remaining, false)];
  }

  const shelves = shelve(threads, signals, isWorking);
  const out: InboxItem[] = [];
  // A lone Recent shelf needs no heading.
  const headed = shelves.pinned.length + shelves.running.length + shelves.attention.length > 0;
  const header = (shelf: Shelf) => {
    if (!headed) return;
    out.push({ kind: "header", key: `h:${shelf}`, shelf, ...SHELF[shelf], count: shelves[shelf].length, first: out.length === 0 });
  };
  for (const shelf of ["pinned", "running", "attention"] as const) {
    if (!shelves[shelf].length) continue;
    header(shelf);
    out.push(...rows(shelves[shelf]));
  }

  const recent = shelves.recent;
  if (recent.length) {
    header("recent");
    const page = window(recent.length, pages.recent, INBOX_FIRST_PAGE);
    // The selected thread is never paged away.
    const selected = activeId ? recent.findIndex((t) => t.id === activeId) : -1;
    const shown = Math.max(page.shown, selected + 1);
    // Full rows first; from the first daemon-Older thread or the RECENT_FULL-th row on, slim rows.
    const firstSlim = recent.findIndex((t, i) => i >= RECENT_FULL || inOlder(t, signals));
    const slimFrom = firstSlim < 0 ? recent.length : firstSlim;
    const index = new Map(recent.map((t, i) => [t.id, i]));
    out.push(...rows(recent.slice(0, shown), (t) => index.get(t.id)! >= slimFrom));
    const remaining = recent.length - shown;
    // The computers' unlisted threads are the oldest: they page in after the listed ones.
    out.push(...more("more:recent", remaining + omitted, remaining === 0));
  }
  // A pager belongs to a group with rows: with none listed, the screen shows its empty state (which offers the older
  // threads when nothing narrows the list), never a lone "Show 25 more".
  return out;
}

export type InboxEmptyFilter = {
  /** Home's tile the inbox was opened for (`?show=`). */
  show: "running" | "needs" | "review" | null;
  /** The chosen project's name. */
  project?: string;
  agent?: string;
  query: string;
  archived: boolean;
  /** Threads the computers have not listed yet. */
  omitted: number;
};

export type InboxEmpty = {
  icon: "magnifyingglass" | "bolt" | "hand.raised" | "checkmark.circle" | "folder" | "archivebox" | "text.bubble";
  title: string;
  detail: string;
  /** `clear` drops every filter; `search` only the search; `older` pages in the unlisted threads. */
  action: { kind: "clear" | "search" | "older"; title: string } | null;
};

/**
 * The inbox with nothing to show: one centred state naming what narrowed it and the way out. The most specific
 * filter speaks (a search, then Home's tile, then the archive, a project, an agent).
 */
export function inboxEmpty(f: InboxEmptyFilter): InboxEmpty {
  const showAll = { kind: "clear" as const, title: "Show all threads" };
  const query = f.query.trim();
  if (query)
    return {
      icon: "magnifyingglass",
      title: `No results for “${query}”`,
      detail: "Check the spelling or try another word.",
      action: { kind: "search", title: "Clear search" },
    };
  const where = f.project ? ` in ${f.project}` : "";
  if (f.show === "review")
    return { icon: "checkmark.circle", title: `Nothing to review${where}`, detail: "Finished threads you haven't opened yet show up here.", action: showAll };
  if (f.show === "needs")
    return { icon: "hand.raised", title: `Nothing needs you${where}`, detail: "Threads waiting for an approval, an answer or a retry show up here.", action: showAll };
  if (f.show === "running")
    return { icon: "bolt", title: `No agents are working${where}`, detail: "Threads with an agent at work show up here.", action: showAll };
  const agent = f.agent ? `${f.agent} ` : "";
  if (f.archived)
    return {
      icon: "archivebox",
      title: `No archived ${agent}threads${where}`,
      detail: "Threads you archive show up here.",
      action: f.project || f.agent ? showAll : null,
    };
  if (f.omitted > 0)
    return {
      icon: "text.bubble",
      title: `No recent ${agent}threads${where}`,
      detail: "Older threads are still on your computers.",
      action: { kind: "older", title: "Show older threads" },
    };
  if (f.project)
    return { icon: "folder", title: `No ${agent}threads in ${f.project}`, detail: "Start one from Home, or show every project.", action: showAll };
  if (f.agent) return { icon: "text.bubble", title: `No ${f.agent} threads`, detail: "Choose another agent, or show all of them.", action: showAll };
  return { icon: "text.bubble", title: "No threads yet", detail: "Start a conversation and it shows up here.", action: null };
}
