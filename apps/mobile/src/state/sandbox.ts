// A thread that runs in a sandbox, as the phone says it: the row's and the header's words, which messages wait for the sandbox
// and the one live line under them, what a failed or vanished sandbox offers, and what "Delete sandbox" asks. Setting sandboxes
// up and starting one stay on the computer. The words come from `packages/kybern-client/src/sandboxes.ts`. Pure; `features/Sandbox.tsx`
// draws it and makes the calls.
import {
  canDeleteSandbox,
  canSleepSandbox,
  sandboxLabel,
  sandboxSentence,
  sandboxStartingLine,
  sandboxStateWord,
  sandboxThreadState,
} from "../../../../packages/kybern-client/src/sandboxes.ts";
import type { PendingSend } from "../../../../packages/kybern-client/src/pendingSends.ts";
import { runHereLabel, sandboxFailure, sandboxLostCopy } from "../../../../packages/kybern-client/src/sandboxRecovery.ts";
import type { ApprovalDecision, QueuedMessage, SandboxEnvCardInput, SandboxSetupCardInput, SandboxGetResult, SandboxStage, Thread, ThreadSandbox } from "../../../../packages/kybern-client/src/types.ts";
import { sandboxLook, type ProblemModel } from "./problems.ts";

type SandboxThread = Pick<Thread, "status" | "sandbox" | "provider">;

/** "acme-web-2 at Boat, asleep": what a screen reader hears for the tile. */
export const sandboxSpoken = sandboxSentence;

/** "acme-web-2 · Asleep"; the name alone while the sandbox is simply there. */
export function sandboxPlace(sandbox: Pick<ThreadSandbox, "service" | "name" | "stage">): string {
  const word = sandboxStateWord(sandbox);
  const name = sandboxLabel(sandbox);
  return word ? `${name} · ${word}` : name;
}

/** Beside the tile on a thread's row: the step while it starts, else the sandbox and its state. */
export function sandboxRowText(thread: SandboxThread): string {
  const sandbox = thread.sandbox!;
  if (sandbox.stage === "starting" && thread.status !== "awaiting-approval") return sandboxThreadState(thread)?.word ?? sandboxPlace(sandbox);
  if (sandbox.stage === "failed") return `${sandboxLabel(sandbox)} · Couldn’t start`;
  return sandboxPlace(sandbox);
}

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

/** What the phone says and offers for a sandbox that failed. What has to be fixed on the computer is said, never a button. */
export function failedSandbox(thread: Pick<Thread, "sandbox">, { waiting, computer }: { waiting: boolean; computer?: string }): { problem: ProblemModel; again: string; runThere: string } {
  const { view, again, runHere } = sandboxFailure(thread.sandbox?.problem, { waiting, computer: computerName(computer) });
  const { kind, subject, title, body, detail } = view;
  return { problem: { kind, ...(subject ? { subject } : {}), ...sandboxLook(subject ?? "", kind), title, body, actions: [], detail }, again: again.label, runThere: runHere.label };
}

/** What went with a sandbox that vanished; `null` when nothing was lost. */
export function lostSandbox(sandbox: ThreadSandbox, lost: SandboxGetResult["lost"], computer?: string): { problem: ProblemModel; runThere: string } | null {
  const copy = sandboxLostCopy(sandbox, lost, computerName(computer));
  return copy && { problem: { kind: "not_found", tone: "warning", icon: "exclamationmark.triangle", ...copy, actions: [], detail: "" }, runThere: runHereLabel(computerName(computer)) };
}

// ---- the thread menu ----

export const offersSleep = (thread: Pick<Thread, "status" | "sandbox">): boolean => thread.status !== "archived" && !!thread.sandbox && canSleepSandbox(thread.sandbox);
export const offersDelete = (thread: Pick<Thread, "sandbox">): boolean => !!thread.sandbox && canDeleteSandbox(thread.sandbox);

// ---- its files ----

/** Why the sandbox's own files and changes can't be read now; `null` while it is up. */
export function sandboxClosed(sandbox: Pick<ThreadSandbox, "stage"> | null | undefined): { title: string; detail: string } | null {
  switch (sandbox?.stage) {
    case "asleep":
      return { title: "The sandbox is asleep", detail: "Reply in the thread to wake it." };
    case "starting":
      return { title: "The sandbox is starting", detail: "This shows up when it runs." };
    case "deleted":
      return { title: "The sandbox is deleted", detail: "Reply in the thread to continue in a new one." };
    case "saving":
      return { title: "The sandbox is saving", detail: "This shows up when it runs again." };
    case "failed":
      return { title: "The sandbox isn’t running", detail: "Open the thread to see why." };
    default:
      return null;
  }
}

// ---- the cards ----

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
export const envCopyLabel = (files: number): string => (files === 1 ? "Copy 1 file" : `Copy ${files} files`);

/** A pull request's own headings as bold lines, so that none of them outweighs its title on the card. Code keeps its `#`. */
export const quietHeadings = (body: string): string =>
  body
    .split(/(```[\s\S]*?(?:```|$))/g)
    .map((part) => (part.startsWith("```") ? part : part.replace(/^#{1,6} +(.+?)(?: +#+)? *$/gm, (_, words: string) => `**${words.replaceAll("**", "")}**`)))
    .join("");
