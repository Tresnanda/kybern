// Threads that run in a sandbox: the words and rules every client shares. What a sandbox service is called and where its
// key is made, the one live line while a sandbox starts, which group of the Sandboxes page a thread is in, who shares a
// sandbox, and the two cards the home machine asks with. No client state here; `docs/design/sandboxes.md` has the shape.
import {
  providerDisplayName,
  SANDBOX_ENV_TOOL,
  SANDBOX_SETUP_TOOL,
  type ApprovalRequest,
  type ProviderKind,
  type SandboxEnvCardInput,
  type SandboxSetupCardInput,
  type SandboxSizeInfo,
  type Thread,
  type ThreadSandbox,
} from "./types.ts";

// ---- the services ----

export interface SandboxServiceFacts {
  name: string;
  /** Where the person makes an API key. */
  keyPage: string;
  /** What a key looks like, for the field's placeholder. */
  keyExample: string;
}

const SERVICES: Readonly<Record<string, SandboxServiceFacts>> = {
  boat: { name: "Boat", keyPage: "https://boat.dev/dashboard", keyExample: "boat_…" },
  instabox: { name: "instabox", keyPage: "https://dashboard.instabox.sh/api-keys", keyExample: "ibk_…" },
};

/** What Kybern knows about a service by itself; `null` for one this version hasn't heard of. */
export const sandboxServiceFacts = (id: string): SandboxServiceFacts | null => (Object.hasOwn(SERVICES, id) ? SERVICES[id]! : null);

/** The service's name; one this version doesn't know shows its id. */
export const sandboxServiceName = (id: string): string => sandboxServiceFacts(id)?.name ?? id;

// ---- a thread's sandbox ----

/** The folder a thread works in: in its sandbox when it has one, where `cwd` is no folder at all. */
export const threadFolder = (thread: Pick<Thread, "cwd" | "sandbox">): string => (thread.sandbox ? thread.sandbox.checkout ?? "" : thread.cwd);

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

/** The host name a browser on this computer opens a sandbox's pages under, one per sandbox. Browsers share cookies between all
 *  ports of `127.0.0.1`, so an untrusted page there could read and set those of the person's other local pages. */
export const sandboxHost = (thread: Pick<Thread, "id" | "sandbox">): string =>
  `sandbox-${(thread.sandbox?.box_id ?? thread.id).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 40)}.localhost`;

type Named = Pick<ThreadSandbox, "service" | "name">;

/** What a sandbox is called where one is meant: its own name, or its service's while it has none (an older daemon, no box yet). */
export const sandboxLabel = (sandbox: Named): string => sandbox.name || sandboxServiceName(sandbox.service);

/** "acme-web-2 at Boat, asleep": the whole of it, for a tooltip and a screen reader. */
export function sandboxSentence(sandbox: Named & Pick<ThreadSandbox, "stage">): string {
  const word = sandboxStateWord(sandbox);
  return `${sandbox.name || "Sandbox"} at ${sandboxServiceName(sandbox.service)}${word ? `, ${word.toLowerCase()}` : ""}`;
}

/** A sandbox's name in `most` letters, cut in the middle: the number at its end is what tells a project's sandboxes apart. */
export function shortSandboxName(name: string, most: number): string {
  const letters = [...name];
  if (letters.length <= most) return name;
  const end = Math.floor(most / 3);
  return `${letters.slice(0, most - 1 - end).join("").trimEnd()}…${letters.slice(-end).join("").trimStart()}`;
}

/** The menu item that deletes a sandbox. The question after it has all of a long name. */
export const deleteSandboxLabel = (sandbox: Pick<ThreadSandbox, "name">): string => `Delete ${shortSandboxName(sandbox.name || "sandbox", 24)}…`;

/** The one live line while a sandbox starts or wakes. */
export function sandboxStartingLine(sandbox: Pick<ThreadSandbox, "step" | "slow_start" | "progress">, agent: ProviderKind): string {
  const name = providerDisplayName(agent);
  switch (sandbox.step) {
    case "copying_skills": {
      // The count only once there is one: "0 of 190" says nothing a moving line doesn't.
      const { done = 0, total = 0 } = sandbox.progress ?? {};
      return done > 0 && done < total ? `Copying your skills… ${done} of ${total}` : "Copying your skills…";
    }
    case "waking":
      return "Waking the sandbox…";
    case "preparing_box":
      return "Preparing the sandbox…";
    case "connecting":
      return "Connecting to the sandbox…";
    case "copying_project":
      return "Copying your project…";
    case "installing_agent":
      return `Installing ${name}…`;
    case "setting_up":
      // The one step that takes long, and only in a sandbox that is no copy of the prepared one.
      return sandbox.slow_start ? "Setting up the project, this can take a minute…" : "Setting up the project…";
    case "signing_in":
      return `Signing in to ${name}…`;
    case "restoring":
      return "Restoring your work…";
    case "starting_agent":
      return `Starting ${name}…`;
    default:
      return "Starting the sandbox…";
  }
}

/** The word beside the service's name on an open thread, or `null` while it is simply there. */
export function sandboxStateWord(sandbox: Pick<ThreadSandbox, "stage">): string | null {
  switch (sandbox.stage) {
    case "starting":
      return "Starting";
    case "asleep":
      return "Asleep";
    case "saving":
      return "Saving";
    case "deleted":
      return "Deleted";
    case "failed":
      return "Not running";
    default:
      return null;
  }
}

/** The composer's placeholder when a reply does more than reply. */
export function sandboxPlaceholder(sandbox: Pick<ThreadSandbox, "stage">): string | undefined {
  return sandbox.stage === "asleep" ? "Reply to wake the sandbox" : sandbox.stage === "deleted" ? "Reply to continue in a new sandbox" : undefined;
}

/** It can be put to sleep now. */
export const canSleepSandbox = (sandbox: Pick<ThreadSandbox, "stage" | "box_id">): boolean => !!sandbox.box_id && (sandbox.stage === "idle" || sandbox.stage === "working");
/** There is a sandbox to delete. */
export const canDeleteSandbox = (sandbox: Pick<ThreadSandbox, "stage" | "box_id">): boolean => !!sandbox.box_id && sandbox.stage !== "saving" && sandbox.stage !== "deleted";

// ---- the Sandboxes page ----

/** The page's groups, in the order they are shown. */
export type SandboxGroup = "needs" | "working" | "asleep";
export const SANDBOX_GROUPS: readonly { id: SandboxGroup; title: string }[] = [
  { id: "needs", title: "Needs you" },
  { id: "working", title: "Working" },
  { id: "asleep", title: "Asleep" },
];

export interface SandboxThreadState {
  group: SandboxGroup;
  /** Why it is there, when the group's title doesn't say it. */
  word?: string;
  /** Somebody has to act: before the threads that are only finished. */
  urgent: boolean;
}

/** Where a sandbox thread is on the page; `null` when it isn't on it (no sandbox, or none any more). */
export function sandboxThreadState(thread: Pick<Thread, "status" | "sandbox" | "provider" | "delegation">): SandboxThreadState | null {
  const sandbox = thread.sandbox;
  if (!sandbox || thread.status === "archived") return null;
  if (thread.status === "awaiting-approval") return { group: "needs", word: "Waiting for your answer", urgent: true };
  switch (sandbox.stage) {
    case "failed":
      return { group: "needs", word: "Couldn’t start", urgent: true };
    case "starting":
      // No agent runs yet: the line in the thread says which part is under way.
      return { group: "working", word: "Starting", urgent: false };
    case "saving":
      return { group: "working", word: "Saving", urgent: false };
    case "working":
      return { group: "working", urgent: false };
    case "asleep":
      return { group: "asleep", urgent: false };
    case "idle":
      // An agent reports to the thread that started it; only its sandbox is still there.
      if (thread.delegation) return { group: "working", word: "Awake", urgent: false };
      return thread.status === "failed" ? { group: "needs", word: "Stopped with a problem", urgent: true } : { group: "needs", word: "Finished", urgent: false };
    case "deleted":
      return null;
  }
}

/** The threads in the same sandbox as `thread`, without it. */
export function sharesSandboxWith<T extends Pick<Thread, "id" | "status" | "sandbox">>(thread: Pick<Thread, "id" | "sandbox">, threads: readonly T[]): T[] {
  const box = thread.sandbox?.box_id;
  return box ? threads.filter((other) => other.id !== thread.id && other.status !== "archived" && other.sandbox?.box_id === box) : [];
}

const quoted = (title: string) => `“${title || "Untitled"}”`;

/** "“A”", "“A” and “B”", "“A”, “B” and 3 others". */
export function namedThreads(titles: readonly string[], most = 3): string {
  const shown = titles.length > most ? titles.slice(0, most - 1) : titles;
  const rest = titles.length - shown.length;
  const parts = [...shown.map(quoted), ...(rest ? [`${rest} others`] : [])];
  return parts.length < 2 ? parts[0] ?? "" : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/** What "Delete sandbox" says: the sandbox's name, every thread it is about, and what becomes of the work. */
export function deleteSandboxCopy(titles: readonly string[], unsaved: number, name?: string | null): { title: string; body: string; confirm: string } {
  const several = titles.length > 1;
  return {
    title: name ? `Delete ${name}?` : several ? `Delete the sandbox of ${titles.length} threads?` : "Delete this sandbox?",
    body: [
      several ? `${namedThreads(titles)} run in it.` : `${namedThreads(titles)} runs in it.`,
      unsaved ? `Kybern saves ${several ? "their" : "its"} work first.` : `The ${several ? "conversations" : "conversation"} and the saved work are kept.`,
      "Reply to continue in a new sandbox.",
    ].join(" "),
    confirm: "Delete sandbox",
  };
}

/** What stays behind when a service is disconnected that still has sandboxes. No `titles`: only the one kept ready for the next thread. */
export function disconnectServiceCopy(service: string, titles: readonly string[]): { title: string; body: string; confirm: string } {
  return {
    title: `Disconnect ${service}?`,
    body: !titles.length
      ? `Kybern keeps a sandbox ready there for the next thread and can’t delete it after this. Delete it at ${service}.`
      : titles.length === 1
        ? `Kybern can’t wake or delete the sandbox of ${namedThreads(titles)} after this, so delete it first if you don’t need it. The conversation and saved work are kept.`
        : `Kybern can’t wake or delete the sandboxes of ${namedThreads(titles)} after this, so delete the ones you don’t need first. Conversations and saved work are kept.`,
    confirm: `Disconnect ${service}`,
  };
}

// ---- sizes ----

type Priced = Pick<SandboxSizeInfo, "price_micros_per_hour" | "currency">;

/** "$0.034 an hour"; `null` when the service doesn't say. The prices shown together (`among`) get the same number of digits,
 *  so they line up: cents, or tenths of a cent when one of them is so low that cents would blur the difference. */
export function sandboxPrice(size: Priced, among: readonly Priced[] = [size]): string | null {
  if (size.price_micros_per_hour == null) return null;
  const digits = among.some((other) => other.price_micros_per_hour != null && other.price_micros_per_hour > 0 && other.price_micros_per_hour < 100_000) ? 3 : 2;
  try {
    return `${new Intl.NumberFormat("en-US", { style: "currency", currency: size.currency ?? "USD", minimumFractionDigits: digits, maximumFractionDigits: digits }).format(size.price_micros_per_hour / 1_000_000)} an hour`;
  } catch {
    return null;
  }
}

/** "4 CPUs". */
export const sandboxCpus = (size: Pick<SandboxSizeInfo, "cpus">): string => `${size.cpus} ${size.cpus === 1 ? "CPU" : "CPUs"}`;
/** "8 GB". */
export function sandboxMemory(size: Pick<SandboxSizeInfo, "memory_mb">): string {
  const memory = size.memory_mb / 1024;
  return `${Number.isInteger(memory) ? memory : memory.toFixed(1)} GB`;
}
/** "2 CPUs, 4 GB". */
export const sandboxSpecs = (size: Pick<SandboxSizeInfo, "cpus" | "memory_mb">): string => `${sandboxCpus(size)}, ${sandboxMemory(size)}`;

// ---- sign-ins ----

const KEY_NAMES: Readonly<Record<string, string>> = {
  ANTHROPIC_API_KEY: "Anthropic",
  OPENAI_API_KEY: "OpenAI",
  GEMINI_API_KEY: "Google Gemini",
  GOOGLE_API_KEY: "Google",
  GROQ_API_KEY: "Groq",
  OPENROUTER_API_KEY: "OpenRouter",
  MISTRAL_API_KEY: "Mistral",
  XAI_API_KEY: "xAI",
  AI_GATEWAY_API_KEY: "Vercel AI Gateway",
  CEREBRAS_API_KEY: "Cerebras",
  TOGETHER_API_KEY: "Together",
  DEEPSEEK_API_KEY: "DeepSeek",
  CURSOR_API_KEY: "Grok or Cursor",
  OPENCODE_API_KEY: "OpenCode",
};
/** Whose key a variable holds, for a person. */
export const keyVariableName = (variable: string): string => KEY_NAMES[variable] ?? variable;

// ---- the cards ----

/** The card that asks which env files may be copied to a service. */
export function sandboxEnvCardInput(approval: Pick<ApprovalRequest, "tool_name" | "input">): SandboxEnvCardInput | null {
  if (approval.tool_name !== SANDBOX_ENV_TOOL) return null;
  const input = approval.input as unknown as SandboxEnvCardInput | null;
  return input && typeof input === "object" && Array.isArray(input.env_files) ? input : null;
}

/** The card with the setup steps an agent worked out. */
export function sandboxSetupCardInput(approval: Pick<ApprovalRequest, "tool_name" | "input">): SandboxSetupCardInput | null {
  if (approval.tool_name !== SANDBOX_SETUP_TOOL) return null;
  const input = approval.input as unknown as SandboxSetupCardInput | null;
  return input && typeof input === "object" && Array.isArray(input.steps) ? input : null;
}

/** The env files a project normally runs with, in any folder: only these start ticked on the env files card. Any other
 *  (`.env.production`, `.env.keys`, …) is left for the person to tick, so a reflex Enter never sends secrets. */
const USUAL_ENV_FILES: ReadonlySet<string> = new Set([".env", ".env.local", ".env.development", ".env.development.local"]);
export const isUsualEnvFile = (path: string): boolean => USUAL_ENV_FILES.has(path.slice(path.lastIndexOf("/") + 1));

/** What the env files card ticks at first, whatever the daemon marked: an older one marked every file. */
export const defaultEnvFiles = (input: Pick<SandboxEnvCardInput, "env_files">): string[] => input.env_files.map((file) => file.path).filter(isUsualEnvFile);
