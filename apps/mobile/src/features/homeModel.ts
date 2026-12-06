// Home's overview in Kybern's September voice: a light display greeting with
// one caption line, a bento of status tiles, then what to pick up and the
// space's projects as cards. Every number is counted from what the phone
// really has (the threads list, the attention signals, activity, tasks); a stat
// the data can't support is left out, never estimated. Pure, so it runs in
// tests.
//
//   ◗ Good evening
//     Sunday, 6 December · 2 threads need you
//   ┌──────────────────┐ ┌──────────────┐
//   │ 3          ◎◎    │ │ 1        ◎   │  Running: count + harness logos
//   │                  │ │ • Running    │
//   │ • Needs you      │ └──────────────┘
//   │ Fix the login    │ ┌──────────────┐
//   │ redirect         │ │ 2            │  To review
//   └──────────────────┘ │ • To review  │
//    hero: count, logos, └──────────────┘
//    the newest thread
//   ┌────────────────────────────────────┐
//   │ • Activity      2 agents · 1 process│  live agents, processes, monitors
//   └────────────────────────────────────┘
//   [kybern · 2 running] [site · Idle] …          `projectState`
//
// Strings are whole sentences picked by plural rules (`plural`).
import type { AttentionSignals } from "../../../../packages/kybern-client/src/threadAttention.ts";
import { isSubagentThread } from "../../../../packages/kybern-client/src/subagents.ts";
import { providerDisplayName, type ProviderKind, type TaskItem, type Thread, type ThreadActivitySummary } from "../../../../packages/kybern-client/src/types.ts";
import { count, plural } from "../state/format.ts";
import { rowStatus } from "./inboxModel.ts";

/** Which Home tile a top-level thread counts toward; null for none. */
export type HomeBucket = "running" | "needs" | "review";

/**
 * The column a thread counts toward, from the inbox's row status: an agent at
 * work is Running; a request, a question or a failed turn Needs you; a
 * finished turn nobody has opened yet is To review. Pinning doesn't change
 * it, so a column and the list it opens agree.
 */
export function homeBucket(thread: Thread, signals: AttentionSignals, working: boolean): HomeBucket | null {
  const status = rowStatus(thread, signals, working);
  if (status === "working") return "running";
  if (status === "approval" || status === "input" || status === "failed") return "needs";
  if (status === "done") return "review";
  return null;
}

export type HomeCounts = Record<HomeBucket, number>;

export function homeCounts(threads: readonly Thread[], signals: AttentionSignals, isWorking: (thread: Thread) => boolean): HomeCounts {
  const counts: HomeCounts = { running: 0, needs: 0, review: 0 };
  for (const thread of threads) {
    const bucket = homeBucket(thread, signals, isWorking(thread));
    if (bucket) counts[bucket]++;
  }
  return counts;
}

// ---- the space's live threads and what is at work in them ----

/**
 * The active space's live top-level threads, newest first: no subagents,
 * delegated children or archived ones. Home's bento, its project cards, "Pick
 * up a thread" and the Activity page all count from these, so a number on Home
 * and the list it opens never disagree.
 */
export function spaceThreads(threads: readonly Thread[], projects: readonly { id: string }[]): Thread[] {
  const ids = new Set(projects.map((p) => p.id));
  return threads
    .filter((t) => ids.has(t.project_id) && !t.parent_thread_id && !isSubagentThread(t) && !t.delegation && t.status !== "archived")
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

type Activity = Pick<ThreadActivitySummary, "thread_id" | "active_agents" | "active_processes" | "active_monitors">;

/** One thread at work, as the Activity tile counts it and the Activity page lists it. */
export type ActivityRow = { thread: Thread; agents: number; processes: number; monitors: number };

/**
 * What is at work in the space's threads (`spaceThreads`), newest first: every
 * thread that is working or has live agents, processes or monitors, with those
 * counts. The one selector behind the Activity tile and the Activity page, so
 * "1 process" on Home is a row with that process on the page.
 */
export function activityRows(
  live: readonly Thread[],
  activity: readonly Activity[],
  isWorking: (thread: Thread) => boolean,
): ActivityRow[] {
  const byThread = new Map<string, Activity>();
  for (const a of activity) byThread.set(a.thread_id, a);
  const rows: ActivityRow[] = [];
  for (const thread of live) {
    const a = byThread.get(thread.id);
    const agents = a?.active_agents ?? 0;
    const processes = a?.active_processes ?? 0;
    const monitors = a?.active_monitors ?? 0;
    if (!isWorking(thread) && !(agents + processes + monitors)) continue;
    rows.push({ thread, agents, processes, monitors });
  }
  return rows;
}

/** "2 agents · 1 process · 1 monitor": the parts that are at work, in that order. */
export function workParts(work: Pick<ActivityRow, "agents" | "processes" | "monitors">): string[] {
  return [
    work.agents ? count(work.agents, "agent") : null,
    work.processes ? count(work.processes, "process", "processes") : null,
    work.monitors ? count(work.monitors, "monitor") : null,
  ].filter((part): part is string => part !== null);
}

// ---- the bento ----

/** A Home tile: the three thread buckets and live activity. Each opens its list. */
export type HomeTileKey = HomeBucket | "activity";

/** Harness logos a tile shows, front first. */
export const TILE_MARKS = 3;

export type HomeBento = {
  /** The hero: who is waiting on you, their harnesses and the newest such thread's title. */
  needs: { count: number; marks: ProviderKind[]; top: string | null; spoken: string };
  running: { count: number; marks: ProviderKind[]; spoken: string };
  review: { count: number; spoken: string };
  /**
   * `line` is "2 agents · 1 process", "1 thread working" when a thread works
   * with nothing else live, or null (Idle) exactly when the Activity page is
   * empty. `threads` is the page's row count.
   */
  activity: { count: number; threads: number; line: string | null; spoken: string };
};

/** "a", "a and b", "a, b and c". */
function andList(all: readonly string[]): string {
  return all.length <= 1 ? (all[0] ?? "") : `${all.slice(0, -1).join(", ")} and ${all[all.length - 1]}`;
}
/** "Claude Code and Codex". */
const names = (kinds: readonly ProviderKind[]) => andList(kinds.map(providerDisplayName));

/**
 * Home's tiles from the space's live threads (`spaceThreads`) and activity:
 * the same buckets as `homeCounts`, plus the distinct harnesses in a bucket
 * (newest first, up to three) and the newest waiting thread's title. Activity
 * is summed from `activityRows`, the Activity page's own list. Nothing else is
 * inferred. `spoken` is each tile's whole accessible name.
 */
export function homeBento(
  threads: readonly Thread[],
  signals: AttentionSignals,
  isWorking: (thread: Thread) => boolean,
  activity: readonly Activity[],
): HomeBento {
  const counts: HomeCounts = { running: 0, needs: 0, review: 0 };
  const marks: Record<"needs" | "running", ProviderKind[]> = { needs: [], running: [] };
  let top: string | null = null;
  for (const thread of threads) {
    const bucket = homeBucket(thread, signals, isWorking(thread));
    if (!bucket) continue;
    counts[bucket]++;
    if (bucket === "needs" && top === null) top = thread.title.trim() || "Untitled thread";
    if (bucket === "review") continue;
    const kind = thread.provider?.kind;
    if (kind && !marks[bucket].includes(kind) && marks[bucket].length < TILE_MARKS) marks[bucket].push(kind);
  }
  const rows = activityRows(threads, activity, isWorking);
  const total = { agents: 0, processes: 0, monitors: 0 };
  for (const row of rows) {
    total.agents += row.agents;
    total.processes += row.processes;
    total.monitors += row.monitors;
  }
  const parts = workParts(total);
  // A thread can work with nothing else live (a turn mid-answer): the tile still names it, so it is never Idle over a row.
  const working = rows.length ? plural(rows.length, { one: "{n} thread working", other: "{n} threads working" }) : null;
  const line = parts.length ? parts.join(" · ") : working;
  const withNames = (sentence: string, kinds: readonly ProviderKind[]) => (kinds.length ? `${sentence}, ${names(kinds)}` : sentence);
  return {
    needs: {
      count: counts.needs,
      marks: marks.needs,
      top,
      spoken: counts.needs
        ? withNames(plural(counts.needs, { one: "{n} thread needs you", other: "{n} threads need you" }), marks.needs) +
          (top ? `. Newest: ${top}` : "")
        : "Nothing needs you",
    },
    running: {
      count: counts.running,
      marks: marks.running,
      spoken: counts.running
        ? withNames(plural(counts.running, { one: "{n} thread running", other: "{n} threads running" }), marks.running)
        : "No threads running",
    },
    review: {
      count: counts.review,
      spoken: counts.review ? plural(counts.review, { one: "{n} thread to review", other: "{n} threads to review" }) : "Nothing to review",
    },
    activity: {
      count: total.agents + total.processes + total.monitors,
      threads: rows.length,
      line,
      spoken: parts.length ? `Activity, ${andList(parts)} at work` : working ? `Activity, ${working}` : "Activity, idle",
    },
  };
}

/**
 * A project card's one state line, most urgent first: "1 needs you", then
 * "2 running", then "3 to review", else "Idle". `tone` picks the dot.
 */
export function projectState(counts: HomeCounts): { text: string; tone: HomeBucket | "idle"; spoken: string } {
  if (counts.needs) {
    const text = plural(counts.needs, { one: "{n} needs you", other: "{n} need you" });
    return { text, tone: "needs", spoken: plural(counts.needs, { one: "{n} thread needs you", other: "{n} threads need you" }) };
  }
  if (counts.running) {
    const text = plural(counts.running, { one: "{n} running", other: "{n} running" });
    return { text, tone: "running", spoken: plural(counts.running, { one: "{n} thread running", other: "{n} threads running" }) };
  }
  if (counts.review) {
    const text = plural(counts.review, { one: "{n} to review", other: "{n} to review" });
    return { text, tone: "review", spoken: plural(counts.review, { one: "{n} thread to review", other: "{n} threads to review" }) };
  }
  return { text: "Idle", tone: "idle", spoken: "Idle" };
}

// ---- the greeting line ----

/** "Good morning" before noon (from 5), "Good afternoon" until 6 pm, else "Good evening". */
export function greeting(now: Date): string {
  const hour = now.getHours();
  if (hour >= 5 && hour < 12) return "Good morning";
  if (hour >= 12 && hour < 18) return "Good afternoon";
  return "Good evening";
}

/** "Sunday, 6 December" in the device's locale; Hermes without `Intl` falls back to English. */
export function dateText(now: Date, locale?: string): string {
  try {
    if (typeof Intl !== "undefined" && typeof Intl.DateTimeFormat === "function")
      return new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long" }).format(now);
  } catch {
    // An unknown locale: fall through to the fixed English form.
  }
  const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  return `${days[now.getDay()]}, ${now.getDate()} ${months[now.getMonth()]}`;
}

/** The one count the greeting names: threads that need you first, else tasks to do; null says nothing. */
export function greetingCount(counts: HomeCounts, tasksToDo: number): string | null {
  if (counts.needs > 0) return plural(counts.needs, { one: "{n} thread needs you", other: "{n} threads need you" });
  if (tasksToDo > 0) return plural(tasksToDo, { one: "{n} task to do", other: "{n} tasks to do" });
  return null;
}

/** The caption under the greeting: the date, then the one count when there is one. */
export function homeCaption(now: Date, counts: HomeCounts, tasksToDo: number, locale?: string): string {
  const count = greetingCount(counts, tasksToDo);
  return count ? `${dateText(now, locale)} · ${count}` : dateText(now, locale);
}

/** Open tasks a person can pick up: to do and inbox. */
export function tasksToDo(tasks: readonly TaskItem[]): number {
  return tasks.filter((t) => t.status === "todo" || t.status === "inbox").length;
}
