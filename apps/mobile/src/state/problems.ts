// Actionable errors on the phone: any failure, in plain words, with the fix this phone can offer. The words come from the shared
// `describeProblem` (`packages/kybern-client/src/problems.ts`); this layer adds what only the phone knows. It never installs,
// signs in or updates anything on a computer, so a fix that needs the computer says so and names it ("Install it on SatyaMas,
// then check again"), and the button is the check. Pure: `ui/Problem.tsx` draws the model, `runtime.errorText` flattens it to a
// sentence for the places that still hold a string.
import { describeProblem, plainSentence, SANDBOX_SIGN_IN_ACTION, toolLabel, type ProblemView } from "../../../../packages/kybern-client/src/problems.ts";
import { ghProblem } from "../../../../packages/kybern-client/src/prReview.ts";
import { errorMessage, problemOf } from "../../../../packages/kybern-client/src/problem.ts";
import { onSandboxComputer, sandboxFixedThere } from "../../../../packages/kybern-client/src/sandboxRecovery.ts";
import { shortMachineName } from "../../../../packages/kybern-client/src/forkMachine.ts";
import { SANDBOX_SUBJECTS, type Problem, type ProblemKind, type ProviderKind } from "../../../../packages/kybern-client/src/types.ts";
import type { IconName } from "../ui/icons.ts";

export type ProblemTone = "info" | "warning" | "danger" | "neutral";

/** What the phone itself can do about a problem. A fix that runs on the computer is words, not a button. */
export type ProblemActionId = "retry" | "open_machines";

export interface ProblemButton {
  id: ProblemActionId;
  label: string;
}

export interface ProblemModel {
  kind: ProblemKind;
  /** What it is about, when the kind alone does not say: "gh", "github_remote", "machine". */
  subject?: string;
  tone: ProblemTone;
  icon: IconName;
  /** The outcome or the fix, sentence case, no final period. */
  title: string;
  /** One sentence on what to do next. */
  body: string;
  /** At most two, in order: the first leads. Only the ones this phone can run. */
  actions: ProblemButton[];
  /** The technical text, verbatim, behind Show details and Copy. */
  detail: string;
}

export interface PhoneContext {
  /** A verb phrase for "Couldn't …": "send your message", "load the changes". */
  action: string;
  /** What a setup fix unlocks, for "Install GitHub CLI to …"; defaults to `action`. */
  goal?: string;
  /** The computer the call ran on. Unset: "your computer". */
  machine?: string;
  /** Said last when the person's work is safe: "Your message is saved." */
  note?: string;
  /** For something the phone does not send by itself later: what happened while the computer was out of reach, and what to
   *  do once it is back ("Choose again"). Reconnecting alone must not read as sending. */
  unsent?: { title: string; again: string };
}

/** The tone and glyph a kind of problem wears. */
export function problemLook(kind: ProblemKind): { tone: ProblemTone; icon: IconName } {
  switch (kind) {
    case "tool_missing": return { tone: "info", icon: "terminal" };
    case "update_needed": return { tone: "info", icon: "arrow.down.circle" };
    case "signed_out":
    case "permission": return { tone: "warning", icon: "lock" };
    case "conflict":
    case "invalid_input": return { tone: "warning", icon: "exclamationmark.triangle" };
    case "offline": return { tone: "neutral", icon: "wifi.slash" };
    case "not_found": return { tone: "neutral", icon: "questionmark.circle" };
    case "mcp_sign_in_required": return { tone: "warning", icon: "key" };
    case "mcp_missing_variable":
    case "mcp_upstream_redirect": return { tone: "warning", icon: "exclamationmark.triangle" };
    case "machine_offline": return { tone: "neutral", icon: "wifi.slash" };
    default: return { tone: "danger", icon: "exclamationmark.triangle" };
  }
}

/** The agent whose sign-in at the sandbox service ended while Kybern has one that only has to be chosen. A phone can do that. */
export function kybernsSignIn(problem: Problem | null | undefined): { agent: ProviderKind; label: string } | null {
  const action = problem?.action;
  const params = action?.params as { agent?: unknown; prefer?: unknown } | null | undefined;
  return action?.id === SANDBOX_SIGN_IN_ACTION && params?.prefer === "kybern" && typeof params.agent === "string" ? { agent: params.agent as ProviderKind, label: action.label } : null;
}

/** A sandbox that is asleep, or can't be reached for a moment, is not a computer that is offline. */
export function sandboxLook(subject: string, kind: ProblemKind): { tone: ProblemTone; icon: IconName } {
  if (subject === SANDBOX_SUBJECTS.asleep) return { tone: "neutral", icon: "moon" };
  if (kind === "offline") return { tone: "warning", icon: "exclamationmark.triangle" };
  return problemLook(kind);
}

const MACHINES: ProblemButton = { id: "open_machines", label: "Open machines" };

/** Appends `note` (the person's work is safe) to a sentence that already ends with a period. */
const withNote = (body: string, note?: string) => (note ? `${body} ${note}` : body);

/** A request that never got an answer (the phone's fetch failing, a timeout, a blocked connection) is the computer being out of reach. */
const TRANSPORT = /network request failed|fetch failed|app transport security|abort|timed? ?out|failed to connect|connection (?:was )?(?:lost|reset)/i;

function sortedTransport(error: unknown): unknown {
  if (problemOf(error)) return error;
  const message = errorMessage(error);
  if (!TRANSPORT.test(message)) return error;
  return Object.assign(new Error(message), { data: { problem: { kind: "offline", detail: message, retryable: true } } });
}

/** The words, look and phone buttons for `error`, whatever it is. */
export function problemModel(rawError: unknown, context: PhoneContext): ProblemModel {
  const error = sortedTransport(rawError);
  const name = context.machine ? shortMachineName(context.machine) : undefined;
  const where = name || "your computer";
  const view = describeProblem(error, { action: context.action, goal: context.goal, ...(name ? { machine: name } : {}) });
  // The daemon's own sentence, when it gave one, is said as it is.
  const hinted = !!problemOf(error)?.hint;
  const retry = [view.action, view.secondary].find((action) => action?.id === "retry");
  const retryButton: ProblemButton[] = retry ? [{ id: "retry", label: retry.label }] : [];
  const make = (title: string, body: string, actions: ProblemButton[], kind: ProblemKind = view.kind): ProblemModel => ({
    kind,
    ...(view.subject ? { subject: view.subject } : {}),
    ...problemLook(kind),
    title,
    body: withNote(body, context.note),
    actions: actions.slice(0, 2),
    detail: view.detail,
  });

  if (view.subject?.startsWith("sandbox_")) {
    // The daemon names the service and the agent, so its words come first; they are about the computer it runs on, which has a
    // name from here.
    const fix = sandboxFixedThere(view.subject) && !kybernsSignIn(problemOf(error)) ? ` Do this in Kybern on ${where}.` : "";
    // Waking is a reply, and what a sandbox can't do yet it can't do again.
    const again = view.subject === SANDBOX_SUBJECTS.asleep || view.subject === SANDBOX_SUBJECTS.unsupported ? [] : [{ id: "retry" as const, label: "Try again" }];
    return { ...make(onSandboxComputer(view.title, where), `${onSandboxComputer(view.body, where)}${fix}`, again), ...sandboxLook(view.subject, view.kind) };
  }

  switch (view.kind) {
    case "tool_missing":
      // Mobile never installs remotely: the fix is on the computer, and the button checks again.
      if (view.subject) return make(view.title, `Install it on ${where}, then check again.`, retryButton);
      break;
    case "signed_out":
      if (view.subject === "machine") return make(`Pair ${name ?? "this computer"} again`, `${name ?? "That computer"} no longer recognizes this phone. Pair it again.`, [MACHINES]);
      if (view.subject === "gh") return make(view.title, `Sign in to GitHub on ${where}, then check again.`, retryButton);
      return make(view.title, `Sign in on ${where}, then try again.`, retryButton);
    case "permission":
      if (view.subject === "machine") return make(`This phone can't verify ${name ?? "that computer"}`, "Its secure identity changed or isn't trusted yet. Check it before connecting.", [MACHINES]);
      break;
    case "not_found":
      if (view.subject === "github_remote") return make(view.title, `Add a GitHub remote to this project on ${where}, then check again.`, retryButton);
      break;
    case "update_needed":
      return make(view.title, `Update Kybern on ${where}, then try again.`, [{ id: "retry", label: "Try again" }]);
    case "offline":
      if (context.unsent) return make(context.unsent.title, `Can't reach ${where}. ${context.unsent.again} once it is back.`, [...retryButton, MACHINES]);
      if (!view.subject && !name) return make("Can't reach your computer", "Check your connection and that it is awake. Kybern reconnects by itself.", [...retryButton, MACHINES]);
      if (!hinted) return make(view.title, "Make sure it is awake and online. Kybern reconnects by itself.", [...retryButton, MACHINES]);
      return make(view.title, view.body, [...retryButton, MACHINES]);
    // The MCP gateway is set up and signed in to on the computer (Settings → Tools there); the phone only checks again.
    case "mcp_sign_in_required":
      return make(view.title, hinted ? view.body : `Sign in on ${where}, then check again.`, retryButton);
    case "mcp_server_failed":
      if (!hinted) return make(view.title, `Check its command or address in Settings → Tools on ${where}, then try again.`, retryButton);
      break;
    case "mcp_missing_variable":
      if (!hinted) return make(view.title, `Set it on ${where}, or enter the value in Settings → Tools there. New sessions get the server then.`, retryButton);
      break;
    case "mcp_upstream_redirect":
      return make(view.title, `Kybern never follows a redirect with your sign-in. Check the server's address in Settings → Tools on ${where}.`, retryButton);
    case "machine_offline":
      if (context.unsent) return make(context.unsent.title, `Can't reach ${where}. ${context.unsent.again} once it is back.`, [...retryButton, MACHINES]);
      return make(view.title, view.body, [...retryButton, MACHINES]);
    case "internal":
      if (view.subject === "clock") return make("Check this phone's clock", `This phone and ${where} disagree about the time. Turn on automatic time on both, then try again.`, retryButton);
      break;
  }
  return make(view.title, view.body, retryButton);
}

/** The buttons a screen can show for `problem`: Retry only when it can retry, at most two, the first leads. */
export function visibleActions(problem: Pick<ProblemModel, "actions">, canRetry: boolean): ProblemButton[] {
  return problem.actions.filter((action) => action.id !== "retry" || canRetry).slice(0, 2);
}

/** The model as one or two plain sentences, for text that cannot hold buttons. */
export function problemText(model: ProblemModel): string {
  // The "copy the details" advice only makes sense where Show details is.
  const body = model.body.replace(/^Try again\. If it keeps happening, copy the details and report them\.?/, "Try again.");
  return `${model.title}. ${body}`.replace(/\.+$/, ".");
}

/** A pull request or Actions failure, sorted by `ghProblem`: a missing gh, a signed-out gh and a project with no GitHub remote read the same everywhere. */
export function prProblemModel(error: unknown, context: PhoneContext): ProblemModel {
  const problem = ghProblem(error);
  return problemModel(Object.assign(new Error(errorMessage(error)), { data: { problem } }), context);
}

/** A string is the action alone: `errorText(e, "send your message")`. */
export function contextOf(context: string | PhoneContext | undefined): PhoneContext {
  return typeof context === "string" ? { action: context } : (context ?? { action: "finish that" });
}

/** An error's text, or a model's, as a sentence. */
export function sentenceOf(error: unknown, context?: string | PhoneContext): string {
  return problemText(problemModel(error, contextOf(context)));
}

/** A stored reason (an outbox item's last error) when it already reads as a plain sentence; else nothing, never the raw text. */
export function plainReason(text: string | null | undefined): string | undefined {
  return text && plainSentence(text) ? text.trim() : undefined;
}

export { toolLabel };
export type { ProblemView };
