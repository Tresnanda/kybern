// A thread that runs in a sandbox, as the phone says it: the row's and the header's words, which messages wait for the sandbox
// and the one live line under them, what a failed or vanished sandbox offers, and what "Delete sandbox" asks. Setting sandboxes
// up and starting one stay on the computer. The words come from `packages/kybern-client/src/sandboxes.ts`. Pure; `features/Sandbox.tsx`
// draws it and makes the calls.
import {
  canDeleteSandbox,
  canSleepSandbox,
  sandboxEnvCardInput,
  sandboxLabel,
  sandboxPrice,
  sandboxSentence,
  sandboxServiceName,
  sandboxSetupCardInput,
  sandboxStartingLine,
  sandboxStateWord,
} from "../../../../packages/kybern-client/src/sandboxes.ts";
import type { PendingSend } from "../../../../packages/kybern-client/src/pendingSends.ts";
import { runHereLabel, sandboxFailure, sandboxLostCopy, sandboxTime } from "../../../../packages/kybern-client/src/sandboxRecovery.ts";
import { SANDBOX_GITHUB_SUBJECT, SANDBOX_SIGN_IN_SUBJECT } from "../../../../packages/kybern-client/src/problems.ts";
import { sandboxAgentsCardInput } from "../../../../packages/kybern-client/src/sandboxAgents.ts";
import { higherSandboxLimit, sandboxLimitCardInput, sandboxMoney, sandboxSpendText } from "../../../../packages/kybern-client/src/sandboxCost.ts";
import {
  SANDBOX_SUBJECTS,
  providerDisplayName,
  type ApprovalDecision,
  type ApprovalRequest,
  type ProviderKind,
  type QueuedMessage,
  type SandboxEnvCardInput,
  type SandboxGetResult,
  type SandboxLimitCardInput,
  type SandboxSetupCardInput,
  type SandboxStage,
  type Thread,
  type ThreadSandbox,
} from "../../../../packages/kybern-client/src/types.ts";

type SandboxThread = Pick<Thread, "status" | "sandbox" | "provider">;

/** "acme-web-2 at Boat, asleep": what a screen reader hears for the tile. */
export const sandboxSpoken = sandboxSentence;

/** "acme-web-2 · Asleep" on the thread's own page; the name alone while the sandbox is simply there. */
export function sandboxPlace(sandbox: Pick<ThreadSandbox, "service" | "name" | "stage">): string {
  const word = sandboxStateWord(sandbox);
  const name = sandboxLabel(sandbox);
  return word ? `${name} · ${word}` : name;
}

/** Beside the tile on a thread's row: what the sandbox is called, and whether it sleeps. Any other state says itself elsewhere. */
export const sandboxRowPlace = (sandbox: Pick<ThreadSandbox, "service" | "name" | "stage">): { name: string; asleep: boolean } => ({
  name: sandboxLabel(sandbox),
  asleep: sandbox.stage === "asleep",
});

/** A sandbox that starts or wakes is work under way, although no turn runs yet. */
export const sandboxStarting = (thread: Pick<Thread, "status" | "sandbox">): boolean => thread.status !== "archived" && thread.sandbox?.stage === "starting";
/** The sandbox couldn't start: the thread asks for the reader until it is dismissed. */
export const sandboxFailed = (thread: Pick<Thread, "status" | "sandbox">): boolean => thread.status !== "archived" && thread.sandbox?.stage === "failed";

// ---- messages that wait for the sandbox ----

/** The sandbox takes messages: one that waits then is an ordinary queued follow-up. */
const UP: ReadonlySet<SandboxStage> = new Set<SandboxStage>(["working", "idle"]);

/** What waits stands in the conversation like any sent message, not among the queued follow-ups. */
export function waitsForSandbox(thread: Pick<Thread, "sandbox"> | null | undefined): boolean {
  return !!thread?.sandbox && !UP.has(thread.sandbox.stage);
}

/**
 * Bubbles for messages that wait at the daemon. Only the first stands in the conversation, under the
 * starting line; the others stay in the queue after it, so no turn of the conversation looks under
 * way before the agent is. The same message keeps the same object, so its row never redraws.
 */
export function createWaitingSends() {
  let known = new Map<string, { item: QueuedMessage; send: PendingSend }>();
  let last: readonly PendingSend[] = [];
  return (queued: readonly QueuedMessage[], pending: readonly PendingSend[], at: string): readonly PendingSend[] => {
    if (!queued.length) {
      known = new Map();
      return pending;
    }
    const next = new Map<string, { item: QueuedMessage; send: PendingSend }>();
    const [first, ...later] = queued;
    const after = new Set(later.map((item) => item.id));
    // One this phone just sent already stands there under the same id; a later one waits in the queue, unless it failed.
    const own = new Set(pending.map((send) => send.id));
    const list: PendingSend[] = pending.filter((send) => !after.has(send.id) || send.state === "failed");
    for (const item of [first]) {
      if (own.has(item.id)) continue;
      const before = known.get(item.id);
      const entry =
        before && before.item.message === item.message
          ? before
          : { item, send: { id: item.id, threadId: item.thread_id, message: item.message, at, delivery: "send" as const, state: "accepted" as const } };
      next.set(item.id, entry);
      list.push(entry.send);
    }
    known = next;
    if (list.length === last.length && list.every((send, i) => send === last[i])) return last;
    last = list;
    return list;
  };
}

/** The live line while the sandbox starts, or is about to be woken for a waiting message; `null` when nothing is under way. */
export function sandboxWaitLine(thread: SandboxThread | null | undefined, waiting: boolean): string | null {
  const sandbox = thread?.sandbox;
  if (!sandbox || thread.status === "archived") return null;
  if (sandbox.stage === "starting") return sandboxStartingLine(sandbox, thread.provider.kind);
  if (!waiting) return null;
  if (sandbox.stage === "asleep") return sandboxStartingLine({ step: "waking" }, thread.provider.kind);
  return sandbox.stage === "deleted" ? sandboxStartingLine({ step: null }, thread.provider.kind) : null;
}

// ---- a sandbox that failed or vanished ----

/** The computer a thread belongs to, as it is named in a sentence. */
export const computerName = (computer?: string): string => computer ?? "your computer";

/** What stands in the way, by what a person does about it. */
type WayOut = {
  /** On the thread's row, where its time would be. */
  word: string;
  title: string;
  /** One sentence. */
  body: string;
};

/**
 * The way out of a failed sandbox in as few words as fit on a phone. The daemon's own sentences are longer and stand under
 * "Show details"; a subject without an entry keeps them.
 */
function wayOut(subject: string | undefined, sandbox: Pick<ThreadSandbox, "service">, agent: ProviderKind, computer: string): WayOut | null {
  const service = sandboxServiceName(sandbox.service);
  const later = (why: string): WayOut => ({ word: "Not started", title: "Try again in a few minutes", body: why });
  switch (subject) {
    case SANDBOX_SUBJECTS.off:
      return { word: "Turned off", title: "Turn on sandboxes", body: "They’re off in Kybern’s settings on your computer." };
    case SANDBOX_SUBJECTS.notConnected:
      return { word: "Connect", title: `Connect ${service}`, body: "Approve Kybern on your computer." };
    case SANDBOX_SUBJECTS.keyRefused:
    case SANDBOX_SUBJECTS.keyExpired:
      return { word: "Reconnect", title: `Reconnect ${service}`, body: "Approve Kybern again on your computer." };
    case SANDBOX_SUBJECTS.keyLimited:
      return { word: "Reconnect", title: `Reconnect ${service}`, body: "Approve everything Kybern asks for on your computer." };
    case SANDBOX_SUBJECTS.agentSignedOut:
    case SANDBOX_SIGN_IN_SUBJECT:
      return { word: "Sign in", title: `Sign in to ${providerDisplayName(agent)}`, body: "Do it in Kybern on your computer." };
    case SANDBOX_GITHUB_SUBJECT:
      return { word: "Sign in", title: "Sign in to GitHub", body: `Do it in Kybern on ${computer}.` };
    case SANDBOX_SUBJECTS.outOfCredit:
      return { word: "Add credit", title: `Add credit at ${service}`, body: "Your account there has run out." };
    case SANDBOX_SUBJECTS.planLimit:
      return { word: "Plan limit", title: `Make room at ${service}`, body: "Delete a sandbox you don’t need, or change your plan there." };
    case SANDBOX_SUBJECTS.monthlyLimit:
      return { word: "Over limit", title: "You’re at your monthly limit", body: "Try again to allow this sandbox." };
    case SANDBOX_SUBJECTS.noCapacity:
      return later(`${service} has no free sandbox right now.`);
    case SANDBOX_SUBJECTS.rateLimited:
      return later(`${service} is limiting requests right now.`);
    case SANDBOX_SUBJECTS.unreachable:
      return later(`${service} can’t be reached right now.`);
    case undefined:
      return { word: "Not started", title: "The sandbox didn’t start", body: "Your message is kept." };
    default:
      return null;
  }
}

type FailedThread = Pick<Thread, "sandbox" | "provider">;

/** The amber word on the row of a thread whose sandbox failed. */
export const sandboxFailedWord = (thread: FailedThread): string => wayOut(thread.sandbox?.problem?.subject, thread.sandbox!, thread.provider.kind, "")?.word ?? "Not started";

/** What the phone says and offers for a sandbox that failed. What has to be fixed on the computer is said, never a button. */
export function failedSandbox(thread: FailedThread, { waiting, computer }: { waiting: boolean; computer?: string }): { title: string; body: string; details: string; again: string; runThere: string } {
  const sandbox = thread.sandbox!;
  const { view, again, runHere } = sandboxFailure(sandbox.problem, { waiting, computer: computerName(computer), phone: true });
  const short = wayOut(sandbox.problem?.subject, sandbox, thread.provider.kind, computerName(computer));
  // With the short words, the whole story goes under "Show details", in front of the technical text.
  const story = short && sandbox.problem ? `${view.title}. ${view.body}` : "";
  return { title: short?.title ?? view.title, body: short?.body ?? view.body, details: [story, view.detail].filter(Boolean).join("\n\n"), again: again.label, runThere: runHere.label };
}

/** What went with a sandbox that vanished; `null` when nothing was lost. */
export function lostSandbox(sandbox: ThreadSandbox, lost: SandboxGetResult["lost"], computer?: string): { title: string; body: string; details: string; runThere: string } | null {
  const copy = sandboxLostCopy(sandbox, lost);
  if (!copy) return null;
  const since = lost?.since ? sandboxTime(lost.since) : null;
  return {
    title: "This sandbox is gone",
    body: since ? `Work after ${since} is lost.` : "Nothing was saved yet, so its work is lost.",
    details: `${copy.title}. ${copy.body}`,
    runThere: runHereLabel(computerName(computer)),
  };
}

// ---- the thread menu ----

export const offersSleep = (thread: Pick<Thread, "status" | "sandbox">): boolean => thread.status !== "archived" && !!thread.sandbox && canSleepSandbox(thread.sandbox);
export const offersDelete = (thread: Pick<Thread, "sandbox">): boolean => !!thread.sandbox && canDeleteSandbox(thread.sandbox);

// ---- its files ----

export { sandboxClosed } from "../../../../packages/kybern-client/src/sandboxes.ts";

// ---- the questions ----

/** Asked in the panel over the composer, one at a time: what a sandbox needs before it can go on. */
export const isSandboxQuestion = (approval: ApprovalRequest): boolean =>
  !!(sandboxEnvCardInput(approval) || sandboxSetupCardInput(approval) || sandboxLimitCardInput(approval) || sandboxAgentsCardInput(approval));

/**
 * The one question the panel asks now: the thread's own, oldest first, then the one its agents are at (`next`), so the panel and
 * the conversation never ask two of them at once.
 */
export function sandboxQuestion(own: readonly ApprovalRequest[], next: ApprovalRequest | undefined): ApprovalRequest | null {
  const [first] = own.filter(isSandboxQuestion).sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  return first ?? (next && isSandboxQuestion(next) ? next : null);
}

/** The limit in one line, what the new one costs in the next, and the answer that lasts. */
export function sandboxLimitWords({ status, price_micros_per_hour, currency }: SandboxLimitCardInput): { title: string; body: string; raise: string } {
  const at = status.limit.currency ?? "USD";
  const price = price_micros_per_hour ? sandboxPrice({ price_micros_per_hour, currency }) : null;
  const spent = sandboxSpendText({ amounts: [{ micros: status.spent_micros, currency: at }], at_least: status.at_least, running_seconds: 0 });
  return {
    title: `Go over your ${sandboxMoney({ micros: status.limit.micros, currency: at }, true)} limit?`,
    body: price ? `A new sandbox is ${price}.` : `Sandboxes have cost ${spent ?? "money"} this month.`,
    raise: `Raise to ${sandboxMoney({ micros: higherSandboxLimit(status), currency: at }, true)}`,
  };
}

export type SandboxCardAnswer = Extract<ApprovalDecision, { decision: "submit" }> | { decision: "deny" };

/** Only names the card offered, in its order. */
export const envCardAnswer = (input: SandboxEnvCardInput, chosen: readonly string[]): SandboxCardAnswer => ({
  decision: "submit",
  response: { env_files: input.env_files.map((file) => file.path).filter((path) => chosen.includes(path)) },
});
export const setupCardAnswer = (input: SandboxSetupCardInput): SandboxCardAnswer => ({
  decision: "submit",
  response: { steps: input.steps.map(({ name, run }) => ({ name, run })) },
});

/** A pull request's own headings as bold lines, so that none of them outweighs its title on the card. Code keeps its `#`. */
export const quietHeadings = (body: string): string =>
  body
    .split(/(```[\s\S]*?(?:```|$))/g)
    .map((part) => (part.startsWith("```") ? part : part.replace(/^#{1,6} +(.+?)(?: +#+)? *$/gm, (_, words: string) => `**${words.replaceAll("**", "")}**`)))
    .join("");
