// The sandboxes themselves, for the Sandboxes page: their order and words, who uses each, the days of a month, and the list
// worked out from threads for a machine that can't send one. Agents are counted under the thread that started them and never
// named: `docs/design/sandboxes.md`.
import { addSandboxSpend } from "./sandboxCost.ts";
import { sandboxServiceName, sandboxSpecs } from "./sandboxes.ts";
import { holdsThreads, unusualSystem } from "./sandboxSystems.ts";
import { PROVIDER_DISPLAY_NAME } from "./types.ts";
import type { SandboxBoxCost, SandboxDayCost, SandboxListItem, SandboxListState, SandboxSpend, SandboxUse, Thread, ThreadId } from "./types.ts";

const WORDS: Readonly<Record<SandboxListState, string>> = {
  waiting: "Waiting for you",
  working: "Working",
  on: "On",
  starting: "Starting",
  asleep: "Asleep",
  failed: "Couldn’t start",
  deleting: "Deleting",
};
/** What a sandbox does, in a word. */
export const sandboxListWord = (state: SandboxListState): string => WORDS[state] ?? "On";
/** The same for one in the list. Making one ahead of its threads takes minutes: the project is copied and its setup runs. */
export const listedWord = ({ state, ahead, system }: Pick<SandboxListItem, "state" | "ahead" | "system">): string => (ahead && state === "starting" && holdsThreads(system) ? "Setting up" : sandboxListWord(state));

/** The person has to act. */
export const sandboxNeedsYou = (state: SandboxListState): boolean => state === "waiting" || state === "failed";

/** It is awake, so it costs money, and nothing is under way that ends in sleep or deletion. */
export const canSleepListed = (item: Pick<SandboxListItem, "state" | "prepared">): boolean => !item.prepared && (item.state === "waiting" || item.state === "working" || item.state === "on");

/** What it is called; the service's name for one without. */
export const listedName = (item: Pick<SandboxListItem, "name" | "service">): string => item.name || sandboxServiceName(item.service);

/** The ones that are on, then the ones asleep, then those that new ones are copied from; the newest first in each, so a row only
 *  moves when its sandbox wakes or falls asleep. */
export function sandboxesInOrder<T extends Pick<SandboxListItem, "box_id" | "state" | "prepared" | "created_at">>(items: readonly T[]): T[] {
  const part = (item: T) => (item.prepared ? 2 : item.state === "asleep" ? 1 : 0);
  return [...items].sort((a, b) => part(a) - part(b) || b.created_at.localeCompare(a.created_at) || b.box_id.localeCompare(a.box_id));
}

/** Under a sandbox's name: "16 CPUs, 32 GB · kybern", "Omarchy · 4 CPUs, 8 GB · kybern". */
export const listedPlace = ({ system, cpus, memory_mb, project_name }: Pick<SandboxListItem, "project_name" | "system" | "cpus" | "memory_mb">): string =>
  [unusualSystem(system), cpus && memory_mb ? sandboxSpecs({ cpus, memory_mb }) : null, project_name].filter(Boolean).join(" · ");

export const sandboxAgentCount = (count: number): string => `${count} ${count === 1 ? "agent" : "agents"}`;

/** What a screen reader says for a thread in a sandbox. Its harness is only a logo on screen. */
export const spokenUse = ({ title, provider, agents }: SandboxUse): string =>
  [title || "Untitled", PROVIDER_DISPLAY_NAME[provider], agents?.length ? sandboxAgentCount(agents.length) : null].filter(Boolean).join(", ");

// ---- an older machine ----

type Main = Pick<Thread, "id" | "title" | "provider" | "parent_thread_id" | "delegation">;
type Lister = Main & Pick<Thread, "status" | "project_id" | "sandbox" | "created_at">;

const DEEPEST = 16;

/** `sandboxes.list` worked out from the threads of a machine without it. `known` finds a thread that has no sandbox itself, such as
 *  the one whose agents work in one. `costs` are the month's sandboxes of `sandboxes.cost`, which names no thread's sandbox. */
export function sandboxesOfThreads(threads: readonly Lister[], known: (id: ThreadId) => Main | undefined, costs: readonly SandboxBoxCost[] = []): SandboxListItem[] {
  const boxes = new Map<string, Lister[]>();
  for (const thread of threads) {
    const box = thread.sandbox?.box_id;
    if (box && thread.sandbox!.stage !== "deleted" && thread.sandbox!.state !== "gone") boxes.set(box, [...(boxes.get(box) ?? []), thread]);
  }
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const find = (id: ThreadId) => byId.get(id) ?? known(id);
  return [...boxes].map(([box_id, there]) => {
    const inOrder = [...there].sort((a, b) => a.created_at.localeCompare(b.created_at));
    const sandbox = inOrder[0]!.sandbox!;
    return {
      box_id,
      ...(sandbox.name ? { name: sandbox.name } : {}),
      service: sandbox.service,
      ...(sandbox.system ? { system: sandbox.system } : {}),
      project_id: inOrder[0]!.project_id,
      state: stateOf(there),
      used_by: usedBy(inOrder, find),
      cost: costs.find((one) => one.box_id === box_id)?.cost ?? addSandboxSpend([]),
      created_at: inOrder[0]!.created_at,
    };
  });
}

function stateOf(threads: readonly Lister[]): SandboxListState {
  const stage = (name: string) => threads.some((thread) => thread.sandbox!.stage === name);
  if (stage("saving")) return "deleting";
  if (threads.some((thread) => thread.status === "awaiting-approval")) return "waiting";
  if (stage("failed")) return "failed";
  if (stage("starting")) return "starting";
  if (stage("asleep")) return "asleep";
  return stage("working") ? "working" : "on";
}

function usedBy(threads: readonly Lister[], find: (id: ThreadId) => Main | undefined): SandboxUse[] {
  const used = new Map<ThreadId, SandboxUse>();
  for (const thread of threads) {
    let main: Main = thread;
    for (let level = 0; level < DEEPEST && main.delegation; level++) {
      const parent = main.parent_thread_id ? find(main.parent_thread_id) : undefined;
      if (!parent) break;
      main = parent;
    }
    const one = used.get(main.id) ?? { thread_id: main.id, title: main.title, provider: main.provider.kind, inside: false, agents: [] };
    if (thread.id === main.id) one.inside = true;
    else one.agents!.push(thread.id);
    used.set(main.id, one);
  }
  return [...used.values()];
}

// ---- the month ----

export interface SandboxDay {
  /** `2026-12-30`. */
  date: string;
  /** `null`: nothing ran. */
  cost: SandboxSpend | null;
  /** Its day hasn't begun. */
  ahead: boolean;
}

/** Every day of the month that `now` is in, so the bars keep their places while the month fills up. */
export function sandboxMonth(days: readonly SandboxDayCost[], now: Date, timeZone: string): SandboxDay[] {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const [year, month] = today.split("-") as [string, string];
  const byDate = new Map(days.map((day) => [day.date, day.cost]));
  return Array.from({ length: new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate() }, (_, i) => {
    const date = `${year}-${month}-${String(i + 1).padStart(2, "0")}`;
    return { date, cost: byDate.get(date) ?? null, ahead: date > today };
  });
}

/** How much of the month so far there was at the end of each day, from 0 to 1: its cost, or its time awake while a price isn't
 *  known or there are two currencies. It ends with today. */
export function sandboxAddedUp(days: readonly SandboxDay[]): number[] {
  const past = days.filter((day) => !day.ahead);
  const ran = past.flatMap((day) => (day.cost && day.cost.running_seconds > 0 ? [day.cost] : []));
  const priced = ran.every((cost) => cost.amounts.length === 1 && cost.amounts[0]!.micros > 0 && cost.amounts[0]!.currency === ran[0]!.amounts[0]!.currency);
  let sum = 0;
  const sums = past.map(({ cost }) => (sum += !cost ? 0 : priced ? cost.amounts[0]?.micros ?? 0 : cost.running_seconds));
  return sums.map((value) => (sum > 0 ? value / sum : 0));
}

/** "Dec 30". */
export const sandboxDayLabel = (date: string): string => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** "5 h 12 min", "104 h": from ten hours on nobody compares minutes. */
export function sandboxAwake(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  if (minutes < 1) return "less than a minute";
  const hours = Math.floor(minutes / 60);
  if (hours >= 10) return `${Math.round(minutes / 60).toLocaleString("en-US")} h`;
  return [hours ? `${hours} h` : null, minutes % 60 ? `${minutes % 60} min` : null].filter(Boolean).join(" ");
}

/** An amount or a time where there is little room: "<$0.01", "$4.20+" where a part isn't known, "<1 min". */
export const sandboxShort = (text: string): string => text.replace("less than a minute", "<1 min").replace(/^less than /, "<").replace(/^at least (.*)$/, "$1+");

// ---- deleting ----

/** Who runs in a sandbox, for the question before it is deleted: "“Fix login”", "13 agents of “Rebuild the checkout”". */
export function namedUses(used: readonly SandboxUse[], most = 3): string {
  const shown = used.length > most ? used.slice(0, most - 1) : used;
  const parts = shown.map(({ title, inside, agents }) => {
    const name = `“${title || "Untitled"}”`;
    if (!agents?.length) return name;
    return inside ? `${name} with ${sandboxAgentCount(agents.length)}` : `${sandboxAgentCount(agents.length)} of ${name}`;
  });
  if (shown.length < used.length) parts.push(`${used.length - shown.length} others`);
  return parts.length < 2 ? parts[0] ?? "" : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/** What is asked before the sandbox that new ones are copied from is deleted. */
/** One no thread is in: there is nothing to save. */
export const deleteAheadCopy = (item: Pick<SandboxListItem, "name" | "service">): { title: string; body: string; confirm: string } => ({
  title: `Delete ${listedName(item)}?`,
  body: "No thread uses it.",
  confirm: "Delete sandbox",
});
export const deletePreparedCopy = (item: Pick<SandboxListItem, "name" | "service">): { title: string; body: string; confirm: string } => ({
  title: `Delete ${listedName(item)}?`,
  body: "New sandboxes are copies of it. Kybern makes another one after the next new sandbox.",
  confirm: "Delete sandbox",
});
