// Home's overview in Kybern's September voice: a light display greeting with
// one caption line, a status strip of four numerals, then what to pick up and
// the space's projects as cards. Every number is counted from what the phone
// really has (the threads list, the attention signals, activity, tasks); a stat
// the data can't support is left out, never estimated. Pure, so it runs in
// tests.
//
//   ◗ Good evening
//     Sunday, 6 December · 2 threads need you
//   ┌──────────┬──────────┬──────────┬──────────┐
//   │ 2        │ 1        │ 3        │ 4        │  `homeCounts` + live activity
//   │ • Needs… │ • Running│ • To rev…│ • Activ… │
//   └──────────┴──────────┴──────────┴──────────┘
//   [kybern · 2 running] [site · Idle] …          `projectState`
//
// Strings are whole sentences picked by plural rules (`plural`).
import type { AttentionSignals } from "../../../../packages/kybern-client/src/threadAttention.ts";
import type { TaskItem, Thread } from "../../../../packages/kybern-client/src/types.ts";
import { plural } from "../state/format.ts";
import { rowStatus } from "./inboxModel.ts";

/** Which status-strip column a top-level thread counts toward; null for none. */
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

/** The status strip's columns, in reading order: who is waiting on you comes first. */
export const HOME_STRIP = [
  { key: "needs", title: "Needs you" },
  { key: "running", title: "Running" },
  { key: "review", title: "To review" },
  { key: "activity", title: "Activity" },
] as const;

export type StripKey = (typeof HOME_STRIP)[number]["key"];

/** What a screen reader says for a column: the count and what it counts. */
export function stripSpoken(key: StripKey, count: number): string {
  switch (key) {
    case "needs":
      return plural(count, { one: "{n} thread needs you", other: "{n} threads need you" });
    case "running":
      return plural(count, { one: "{n} thread running", other: "{n} threads running" });
    case "review":
      return plural(count, { one: "{n} thread to review", other: "{n} threads to review" });
    case "activity":
      return plural(count, { one: "Activity, {n} agent or process at work", other: "Activity, {n} agents and processes at work" });
  }
}

/** The Activity column: agents, processes and monitors at work in the given threads. */
export function activityCount(
  activity: readonly { thread_id: string; active_agents: number; active_processes: number; active_monitors: number }[],
  threadIds: ReadonlySet<string>,
): number {
  let n = 0;
  for (const a of activity) if (threadIds.has(a.thread_id)) n += a.active_agents + a.active_processes + a.active_monitors;
  return n;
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
