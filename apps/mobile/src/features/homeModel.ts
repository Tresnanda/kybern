// Home's dashboard, after Synara's Inbox: a greeting line, four tiles and a
// "Today" recap, built only from what the phone really has (the threads list,
// the attention signals, tasks). Every number here is counted from that data;
// a stat the data can't support is left out, never estimated. Pure, so it runs
// in tests.
//
//   Kybern
//   Good evening. Sunday, 6 December. 2 threads need you.
//   [Activity      ] [Needs you 2     ]     tiles: thread buckets (`homeBucket`)
//   [In progress 1 ] [Ready for review 3]
//   Today
//   5 threads were active today, 2 of them new. Most of it went into 📁 kybern.
//   ✳ Claude Code ran 4 of them. 1 thread stopped on an error. Agents spent
//   14m on tasks. You finished 3 tasks today, 2 to go.
//
// Strings are whole sentences picked by plural rules (`plural`), with `{…}`
// slots the screen fills with styled runs (bold numbers, project and agent marks).
import type { AttentionSignals } from "../../../../packages/kybern-client/src/threadAttention.ts";
import type { ProviderKind, TaskItem, Thread } from "../../../../packages/kybern-client/src/types.ts";
import { plural, type PluralForms } from "../state/format.ts";
import { rowStatus } from "./inboxModel.ts";

/** Which Home tile a top-level thread counts toward; null for none. */
export type HomeBucket = "running" | "needs" | "review";

/**
 * The tile a thread counts toward, from the inbox's row status: an agent at
 * work is In progress; a request, a question or a failed turn Needs you; a
 * finished turn nobody has opened yet is Ready for review. Pinning doesn't
 * change it, so a tile and the list it opens agree.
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

/** The tiles, in reading order. `route` is the list each opens (Threads filtered to the bucket). */
export const HOME_TILES = [
  { key: "activity", title: "Activity", icon: "waveform.path" },
  { key: "needs", title: "Needs you", icon: "hand.raised" },
  { key: "running", title: "In progress", icon: "circle.dotted" },
  { key: "review", title: "Ready for review", icon: "checkmark.circle" },
] as const;

/** What a screen reader says for a tile. */
export function tileSpoken(key: (typeof HOME_TILES)[number]["key"], count: number | null): string {
  switch (key) {
    case "activity":
      return "Activity";
    case "needs":
      return plural(count ?? 0, { one: "Needs you, {n} thread", other: "Needs you, {n} threads" });
    case "running":
      return plural(count ?? 0, { one: "In progress, {n} thread", other: "In progress, {n} threads" });
    case "review":
      return plural(count ?? 0, { one: "Ready for review, {n} thread", other: "Ready for review, {n} threads" });
  }
}

// ---- the greeting line ----

/** "Good morning" before noon (from 5), "Good afternoon" until 6 pm, else "Good evening". */
export function greeting(now: Date): string {
  const hour = now.getHours();
  if (hour >= 5 && hour < 12) return "Good morning.";
  if (hour >= 12 && hour < 18) return "Good afternoon.";
  return "Good evening.";
}

/** "Sunday, 6 December." in the device's locale; Hermes without `Intl` falls back to English. */
export function dateSentence(now: Date, locale?: string): string {
  try {
    if (typeof Intl !== "undefined" && typeof Intl.DateTimeFormat === "function")
      return `${new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long" }).format(now)}.`;
  } catch {
    // An unknown locale: fall through to the fixed English form.
  }
  const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  return `${days[now.getDay()]}, ${now.getDate()} ${months[now.getMonth()]}.`;
}

/** The one count the greeting names: threads that need you first, else tasks to do; null says nothing. */
export function greetingCount(counts: HomeCounts, tasksToDo: number): string | null {
  if (counts.needs > 0) return plural(counts.needs, { one: "{n} thread needs you.", other: "{n} threads need you." });
  if (tasksToDo > 0) return plural(tasksToDo, { one: "{n} task to do.", other: "{n} tasks to do." });
  return null;
}

// ---- the recap ----

/** One styled run of a recap sentence. */
export type RecapRun =
  | { kind: "text"; text: string }
  | { kind: "stat"; text: string; tone?: "negative" }
  | { kind: "project"; name: string }
  | { kind: "agent"; provider: ProviderKind; name: string };

export type Recap = { runs: RecapRun[]; spoken: string };

type Slot = Exclude<RecapRun, { kind: "text" }>;

/** Fills a whole sentence's `{slot}`s with runs. Text around the slots stays as written. */
export function fillSentence(template: string, slots: Record<string, Slot>): RecapRun[] {
  const runs: RecapRun[] = [];
  let rest = template;
  for (;;) {
    const match = /\{(\w+)\}/.exec(rest);
    if (!match) break;
    if (match.index) runs.push({ kind: "text", text: rest.slice(0, match.index) });
    const slot = slots[match[1]!];
    runs.push(slot ?? { kind: "text", text: match[0] });
    rest = rest.slice(match.index + match[0].length);
  }
  if (rest) runs.push({ kind: "text", text: rest });
  return runs;
}

/** A plural phrase whose count is a bold stat: `{n}` stays a slot for the number. */
function counted(n: number, forms: PluralForms, slots: Record<string, Slot> = {}, tone?: "negative"): RecapRun[] {
  const sentence = plural(n, { one: forms.one.replace("{n}", "{count}"), other: forms.other.replace("{n}", "{count}") });
  return fillSentence(sentence, { ...slots, count: { kind: "stat", text: plural(n, { one: "{n}", other: "{n}" }), ...(tone ? { tone } : {}) } });
}

const sameDay = (iso: string | null | undefined, start: number) => !!iso && Date.parse(iso) >= start;

export function startOfDay(now: Date): number {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

/** "14m", "1h 5m": the time agents spent, to the minute. */
export function minutesText(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

export type RecapInput = {
  /** The space's live top-level threads (no subagents, delegated children or archived ones). */
  threads: readonly Thread[];
  /** The space's tasks (project tasks in the space, and global ones). */
  tasks: readonly TaskItem[];
  signals: AttentionSignals;
  isWorking: (thread: Thread) => boolean;
  projectName: (id: string) => string | undefined;
  agentName: (kind: ProviderKind) => string;
  now: Date;
};

function topBy<T>(items: readonly T[], key: (item: T) => string): { key: string; count: number } | null {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  let best: { key: string; count: number } | null = null;
  for (const [k, count] of counts) if (!best || count > best.count) best = { key: k, count };
  return best;
}

/**
 * Today's recap, sentence by sentence, each only when the data has it:
 * threads active today (their `updated_at`) and how many began today
 * (`created_at`), the project most of them belong to, the agent behind most of
 * them, threads whose last turn failed, the time task runs took today, and
 * tasks finished today (`status_changed_at`) with what is left to do. Prompts
 * and tokens are not on the phone, so the recap never mentions them.
 */
export function todayRecap(input: RecapInput): Recap {
  const start = startOfDay(input.now);
  const active = input.threads.filter((t) => sameDay(t.updated_at, start));
  const runs: RecapRun[] = [];
  const sentence = (parts: RecapRun[]) => {
    if (runs.length) runs.push({ kind: "text", text: " " });
    runs.push(...parts);
  };
  if (active.length) {
    const fresh = active.filter((t) => sameDay(t.created_at, start)).length;
    sentence(
      fresh
        ? counted(
            active.length,
            fresh === active.length
              ? { one: "You started {n} thread today.", other: "You started {n} threads today." }
              : {
                  one: "{n} thread was active today, {fresh} of them new.",
                  other: "{n} threads were active today, {fresh} of them new.",
                },
            { fresh: { kind: "stat", text: String(fresh) } },
          )
        : counted(active.length, { one: "{n} thread was active today.", other: "{n} threads were active today." }),
    );
    const project = topBy(active, (t) => t.project_id);
    const name = project ? input.projectName(project.key) : undefined;
    if (project && name && active.length > 1 && project.count * 2 > active.length)
      sentence(
        fillSentence(project.count === active.length ? "All of it went into {project}." : "Most of it went into {project}.", {
          project: { kind: "project", name },
        }),
      );
    const agent = topBy(active, (t) => t.provider.kind);
    if (agent) {
      const provider = agent.key as ProviderKind;
      const mark: Slot = { kind: "agent", provider, name: input.agentName(provider) };
      sentence(
        agent.count === active.length
          ? fillSentence(active.length === 1 ? "{agent} ran it." : "{agent} ran all of them.", { agent: mark })
          : counted(agent.count, { one: "{agent} ran {n} of them.", other: "{agent} ran {n} of them." }, { agent: mark }),
      );
    }
    const failed = active.filter((t) => rowStatus(t, input.signals, input.isWorking(t)) === "failed").length;
    if (failed)
      sentence(counted(failed, { one: "{n} thread stopped on an error.", other: "{n} threads stopped on an error." }, {}, "negative"));
  }
  // Time task runs spent today, counted from their own start and end (a run still going counts to now).
  const nowMs = input.now.getTime();
  let worked = 0;
  for (const task of input.tasks)
    for (const run of task.runs) {
      const from = Math.max(Date.parse(run.started_at), start);
      const to = run.ended_at ? Date.parse(run.ended_at) : run.state === "running" || run.state === "waiting" ? nowMs : NaN;
      if (Number.isFinite(from) && Number.isFinite(to) && to > from) worked += to - from;
    }
  if (worked >= 60_000) sentence(fillSentence("Agents spent {time} on tasks.", { time: { kind: "stat", text: minutesText(worked) } }));
  const finished = input.tasks.filter((t) => t.status === "done" && sameDay(t.status_changed_at, start)).length;
  const left = tasksToDo(input.tasks);
  if (finished)
    sentence(
      left
        ? counted(
            finished,
            { one: "You finished {n} task today, {left} to go.", other: "You finished {n} tasks today, {left} to go." },
            { left: { kind: "stat", text: String(left) } },
          )
        : counted(finished, { one: "You finished {n} task today, and nothing is left to do.", other: "You finished {n} tasks today, and nothing is left to do." }),
    );
  const spoken = runs.map((run) => (run.kind === "project" || run.kind === "agent" ? run.name : run.text)).join("");
  return { runs, spoken };
}

/** Open tasks a person can pick up: to do and inbox. */
export function tasksToDo(tasks: readonly TaskItem[]): number {
  return tasks.filter((t) => t.status === "todo" || t.status === "inbox").length;
}

const STATUS_ORDER: Record<string, number> = { needs_review: 0, running: 1, todo: 2, inbox: 3, done: 4 };

/**
 * Home's short task list: what needs a look or is next (needs review, running,
 * to do, inbox; priority, then the latest edit), then what was finished today,
 * checked. `limit` rows.
 */
export function homeTasks(tasks: readonly TaskItem[], now: Date, limit = 3): TaskItem[] {
  const start = startOfDay(now);
  const weight = (p: number) => (p === 0 ? 5 : p);
  return tasks
    .filter((t) => (t.status === "done" ? sameDay(t.status_changed_at, start) : t.status !== "canceled"))
    .sort(
      (a, b) =>
        STATUS_ORDER[a.status]! - STATUS_ORDER[b.status]! ||
        weight(a.priority) - weight(b.priority) ||
        b.updated_at.localeCompare(a.updated_at),
    )
    .slice(0, limit);
}
