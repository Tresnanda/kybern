// What a thread says and offers when its sandbox failed or vanished, the same in both apps. A thread leaves its sandbox only by
// `sandbox.run_here`, and work that is only in the sandbox is left there only after the person said so.
import { problemOf } from "./problem.ts";
import { describeSandboxProblem, SANDBOX_GITHUB_SUBJECT, SANDBOX_RETRY_ACTION, SANDBOX_RUN_HERE_ACTION, SANDBOX_SIGN_IN_SUBJECT, sandboxFixes, type ProblemView, type ProblemViewAction } from "./problems.ts";
import { namedUses } from "./sandboxList.ts";
import { deleteSandboxCopy, namedThreads, sandboxServiceName } from "./sandboxes.ts";
import { SANDBOX_SUBJECTS, type JsonValue, type Problem, type SandboxDeleteParams, type SandboxGetResult, type SandboxListItem, type SandboxLost, type SandboxUnsavedWork, type SandboxUse, type Thread, type ThreadId, type ThreadSandbox } from "./types.ts";

/** What a person fixes in Kybern on a computer. The settings, services and sign-ins are the same on all of their computers. */
const FIXED_IN_KYBERN: ReadonlySet<string> = new Set([
  SANDBOX_SUBJECTS.off,
  SANDBOX_SUBJECTS.notConnected,
  SANDBOX_SUBJECTS.keyRefused,
  SANDBOX_SUBJECTS.keyExpired,
  SANDBOX_SUBJECTS.keyLimited,
  SANDBOX_SUBJECTS.agentSignedOut,
  SANDBOX_SIGN_IN_SUBJECT,
  SANDBOX_GITHUB_SUBJECT,
]);
/** Where to fix `subject` when this client can't: a computer's GitHub login is its own, and a phone fixes none of these. */
export function sandboxFixPlace(subject: string | undefined, computer: string | undefined, phone = false): string | null {
  if (subject === SANDBOX_GITHUB_SUBJECT && computer) return `Do this in Kybern on ${computer}.`;
  return phone && subject !== undefined && FIXED_IN_KYBERN.has(subject) ? "Do this in Kybern on your computer." : null;
}

/** The daemon writes about the computer it runs on. From another one, or from a phone, that computer has a name. */
export const onSandboxComputer = (text: string, computer: string | undefined): string =>
  computer ? text.replace(/\bthis computer\b/g, computer).replace(/\bThis computer\b/g, computer.charAt(0).toUpperCase() + computer.slice(1)) : text;

/** "Run on this computer", "Run on Studio". */
export const runHereLabel = (computer?: string): string => `Run on ${computer ?? "this computer"}`;

export interface SandboxFailure {
  view: ProblemView;
  /** What has to be fixed first, if this client can do it. */
  fix: ProblemViewAction | null;
  again: ProblemViewAction;
  runHere: ProblemViewAction;
}

/**
 * A sandbox that didn't start or is gone while a message waits for it. `computer` is where the thread lives when that isn't the
 * computer the person is at. What this client can't fix is said, not offered (`sandboxFixPlace`). `fixed`: that was done since, so nothing is
 * wrong any more and only starting it is left.
 */
export function sandboxFailure(problem: Problem | null | undefined, { waiting, computer, fixed = false, phone = false }: { waiting: boolean; computer?: string; fixed?: boolean; phone?: boolean }): SandboxFailure {
  const cause: Problem = problem ?? { kind: "internal", title: "The sandbox couldn’t start" };
  const view = describeSandboxProblem(cause);
  const fixes = sandboxFixes(cause);
  const elsewhere = sandboxFixPlace(cause.subject, computer, phone);
  // The daemon's sentence may say it already.
  const said = waiting ? /\bmessages? (?:is|are|and [a-z ]+ are) kept\b/i.test(view.body) : true;
  const body = [onSandboxComputer(view.body, computer), elsewhere, said ? "" : "Your message is kept."].filter(Boolean).join(" ");
  return {
    view: fixed
      ? { ...view, kind: "offline", title: "The sandbox hasn’t started yet", body: waiting ? "Your message is kept." : "", detail: "" }
      : { ...view, title: onSandboxComputer(view.title, computer), body },
    fix: elsewhere || fixed ? null : (fixes.find((action) => action.id !== SANDBOX_RETRY_ACTION && action.id !== SANDBOX_RUN_HERE_ACTION) ?? null),
    again: fixes.find((action) => action.id === SANDBOX_RETRY_ACTION)!,
    runHere: { ...fixes.find((action) => action.id === SANDBOX_RUN_HERE_ACTION)!, label: runHereLabel(computer) },
  };
}

/** `sandbox.run_here` was refused because some work is only in the sandbox: what to ask before it is left there. */
export function leaveUnsavedAsk(error: unknown): { title: string; body: string; keep: string; confirm: string } | null {
  const problem = problemOf(error);
  if (problem?.subject !== SANDBOX_SUBJECTS.unsaved) return null;
  return {
    title: "Go on without the latest work?",
    // With the time of the last save, which only the daemon knows.
    body: describeSandboxProblem(problem).body,
    keep: "Cancel",
    confirm: "Go on without it",
  };
}

/** "28 December at 14:03", as the daemon writes it. */
export function sandboxTime(at: string): string | null {
  const time = new Date(at);
  if (Number.isNaN(time.getTime())) return null;
  const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long" }).format(time);
  return `${day} at ${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`;
}

/** What a vanished sandbox took along, for a thread where nothing waits; `null` when nothing was lost. */
export function sandboxLostCopy(sandbox: Pick<ThreadSandbox, "service">, lost: SandboxGetResult["lost"]): { title: string; body: string } | null {
  if (!lost?.work_lost) return null;
  const since = lost.since ? sandboxTime(lost.since) : null;
  return {
    title: `This sandbox no longer exists at ${sandboxServiceName(sandbox.service)}`,
    body: since ? `What the agent did after ${since} is lost. Everything before that is saved.` : "Nothing was saved yet, so what the agent did there is lost.",
  };
}

// ---- what the daemon says in the thread ----

/** `provider_notice.data` about the thread's sandbox, or `null`. It is about the thread and not about a turn's work, so it stands after the turn. */
export function sandboxNotice(data: JsonValue | null | undefined): { lost?: SandboxLost } | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const { kind, lost } = data as { kind?: JsonValue; lost?: unknown };
  return kind !== "sandbox" ? null : lost ? { lost: lost as SandboxLost } : {};
}

/** The thread's own card about a vanished sandbox (`sandboxLostCopy`, `sandboxFailure`) says what this notice says, and offers the way on. */
export function sandboxCardSays(notice: { at: string; data?: JsonValue | null }, sandbox: Pick<ThreadSandbox, "stage" | "since" | "problem"> | null | undefined): boolean {
  if (!sandbox || !sandboxNotice(notice.data)?.lost?.work_lost) return false;
  const card = sandbox.stage === "deleted" || (sandbox.stage === "failed" && sandbox.problem?.subject === SANDBOX_SUBJECTS.boxGone);
  // The daemon writes the notice and then changes the thread. An earlier loss stays in the history.
  return card && Math.abs(Date.parse(sandbox.since) - Date.parse(notice.at)) < 30_000;
}

// ---- deleting it ----

export interface DeleteSandboxAsk {
  title: string;
  body: string;
  confirm: string;
  /** What `sandbox.delete` gets when the person says yes: exactly what the question named. */
  params: SandboxDeleteParams;
}

/**
 * What to ask before a sandbox is deleted. Its work is saved first; when that was asked for already and still waits, the work can't
 * be saved, and the question is whether to delete it without. `known` finds a thread's title, for a daemon that sends none.
 * `listed` is the sandbox in `sandboxes.list`: with it, agents are counted under the thread that started them and not named.
 */
export function deleteSandboxAsk(
  thread: Pick<Thread, "id" | "sandbox">,
  found: Pick<SandboxGetResult, "threads" | "titles" | "unsaved" | "unsaved_work" | "deleting">,
  known: (id: ThreadId) => string | undefined,
  listed?: Pick<SandboxListItem, "state" | "used_by"> | null,
): DeleteSandboxAsk {
  // Agents aren't in a client's lists.
  const title = (id: ThreadId) => found.titles?.[id] ?? known(id);
  const threads = found.threads.length ? found.threads : [thread.id];
  const params: SandboxDeleteParams = { thread_id: thread.id, threads };
  const name = thread.sandbox?.name;
  const lost = found.unsaved_work ?? [];
  const used = listed?.used_by.some((use) => use.agents?.length) ? listed.used_by : null;
  if (used && (!found.deleting || !lost.length)) return { ...deleteUsedCopy(used, listed!.state === "working" || listed!.state === "waiting", found.unsaved.length > 0, name), params };
  if (!found.deleting || !lost.length) return { ...deleteSandboxCopy(threads.map((id) => title(id) ?? ""), found.unsaved.length, name), params };
  const since = ({ saved_at }: SandboxUnsavedWork) => (saved_at ? sandboxTime(saved_at) : null);
  const only = threads.length === 1 ? lost[0] : undefined;
  const from = (at: string | null) => (at ? `after ${at}` : "from the start");
  const after = only && since(only);
  return {
    title: `Delete ${name ?? "this sandbox"} without saving?`,
    body: !only
      ? ["This isn’t saved and will be lost:", ...(used ? lostByUse(used, lost).map(([who, work]) => `${who} ${from(since(work))}`) : lost.map((work) => `${namedThreads([title(work.thread_id) ?? ""])} ${from(since(work))}`))].join("\n")
      : after
        ? `What the agent did after ${after} isn’t saved and will be lost.`
        : "Nothing is saved yet, so everything the agent did will be lost.",
    confirm: "Delete without saving",
    params: { ...params, without_saving: lost },
  };
}

/** The question about a sandbox that agents work in: the thread they work for, and what becomes of them. */
function deleteUsedCopy(used: readonly SandboxUse[], working: boolean, unsaved: boolean, name: string | null | undefined): { title: string; body: string; confirm: string } {
  const body = [
    `${namedUses(used)} ${used.length === 1 && !used[0]!.inside && used[0]!.agents!.length === 1 ? "runs" : "run"} in it.`,
    working ? "Kybern stops them and saves their work first." : unsaved ? "Kybern saves their work first." : "The conversations and the saved work are kept.",
  ];
  return { title: name ? `Delete ${name}?` : "Delete this sandbox?", body: body.join(" "), confirm: "Delete sandbox" };
}

/** What would be lost, one line for each of the person's threads: with the longest gap of its agents. */
function lostByUse(used: readonly SandboxUse[], lost: readonly SandboxUnsavedWork[]): [who: string, work: SandboxUnsavedWork][] {
  return used.flatMap((use): [string, SandboxUnsavedWork][] => {
    const mine = lost.filter((work) => (use.inside && work.thread_id === use.thread_id) || use.agents?.includes(work.thread_id));
    if (!mine.length) return [];
    const inside = mine.some((work) => work.thread_id === use.thread_id);
    const agents = mine.filter((work) => work.thread_id !== use.thread_id).map((work) => work.thread_id);
    const longest = mine.reduce((a, b) => (!a.saved_at || (b.saved_at && Date.parse(b.saved_at) >= Date.parse(a.saved_at)) ? a : b));
    return [[namedUses([{ ...use, inside, agents }]), longest]];
  });
}

/** The daemon refused `asked`: whether something it didn't name is there now, so that the person has to be asked again. */
export function deleteSandboxAskAgain(asked: SandboxDeleteParams, now: Pick<SandboxGetResult, "threads" | "unsaved_work">): boolean {
  const named = (work: SandboxUnsavedWork) =>
    asked.without_saving!.some((shown) => shown.thread_id === work.thread_id && (!shown.saved_at || (!!work.saved_at && Date.parse(work.saved_at) >= Date.parse(shown.saved_at))));
  return now.threads.some((id) => !asked.threads.includes(id)) || (!!asked.without_saving && !(now.unsaved_work ?? []).every(named));
}
