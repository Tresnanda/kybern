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
import { providerDisplayName, type ProviderKind, type TaskItem, type Thread } from "../../../../packages/kybern-client/src/types.ts";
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

// ---- the bento ----

/** A Home tile: the three thread buckets and live activity. Each opens its list. */
export type HomeTileKey = HomeBucket | "activity";

type Activity = { thread_id: string; active_agents: number; active_processes: number; active_monitors: number };

/** Harness logos a tile shows, front first. */
export const TILE_MARKS = 3;

export type HomeBento = {
  /** The hero: who is waiting on you, their harnesses and the newest such thread's title. */
  needs: { count: number; marks: ProviderKind[]; top: string | null; spoken: string };
  running: { count: number; marks: ProviderKind[]; spoken: string };
  review: { count: number; spoken: string };
  /** `line` is "2 agents · 1 process", or null when nothing is at work. */
  activity: { count: number; line: string | null; spoken: string };
};

/** "a", "a and b", "a, b and c". */
function andList(all: readonly string[]): string {
  return all.length <= 1 ? (all[0] ?? "") : `${all.slice(0, -1).join(", ")} and ${all[all.length - 1]}`;
}
/** "Claude Code and Codex". */
const names = (kinds: readonly ProviderKind[]) => andList(kinds.map(providerDisplayName));

/**
 * Home's tiles from the space's live threads (newest first) and activity: the
 * same buckets as `homeCounts`, plus the distinct harnesses in a bucket (newest
 * first, up to three) and the newest waiting thread's title. Nothing else is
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
  const ids = new Set(threads.map((t) => t.id));
  let agents = 0;
  let processes = 0;
  let monitors = 0;
  for (const a of activity) {
    if (!ids.has(a.thread_id)) continue;
    agents += a.active_agents;
    processes += a.active_processes;
    monitors += a.active_monitors;
  }
  const parts = [
    agents ? count(agents, "agent") : null,
    processes ? count(processes, "process", "processes") : null,
    monitors ? count(monitors, "monitor") : null,
  ].filter((part): part is string => part !== null);
  const line = parts.length ? parts.join(" · ") : null;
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
      count: agents + processes + monitors,
      line,
      spoken: line ? `Activity, ${andList(parts)} at work` : "Activity, idle",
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
