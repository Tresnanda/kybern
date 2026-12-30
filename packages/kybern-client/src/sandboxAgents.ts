// Agents that work in sandboxes: the words and rules both apps share. The card that asks whether agents may use them, the card
// for a pull request an agent wants to open, the one line in the thread that started them, and who may use a tool from there.
import { childStartedAt, type LineageThread } from "./delegations.ts";
import { sandboxCpus, sandboxPrice, sandboxServiceName } from "./sandboxes.ts";
import {
  SANDBOX_AGENTS_TOOL,
  type ApprovalRequest,
  type McpServer,
  type McpServersListResult,
  type SandboxAgentSettings,
  type SandboxAgentsBox,
  type SandboxAgentsCardInput,
  type SandboxAgentsPermission,
  type SandboxAgentsSummary,
  type ThreadId,
} from "./types.ts";

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const boxes = (n: number) => count(n, "sandbox", "sandboxes");

// ---- the cards ----

/** The card that asks whether a project's agents may start sandboxes. */
export function sandboxAgentsCardInput(approval: Pick<ApprovalRequest, "tool_name" | "input">): SandboxAgentsCardInput | null {
  if (approval.tool_name !== SANDBOX_AGENTS_TOOL) return null;
  const input = approval.input as unknown as SandboxAgentsCardInput | null;
  return input && typeof input === "object" && typeof input.service === "string" && typeof input.project_name === "string" ? input : null;
}

export const sandboxAgentsTitle = (input: SandboxAgentsCardInput): string => `Let agents use sandboxes for ${input.project_name}?`;

/** What a yes allows: "Up to 5 sandboxes, up to 16 CPUs each, billed by Boat." */
export const sandboxAgentsAllows = (input: SandboxAgentsCardInput): string =>
  `Up to ${boxes(input.max_sandboxes)}, up to ${sandboxCpus({ cpus: input.max_cpus })} each, billed by ${input.service_name || sandboxServiceName(input.service)}.`;

export const SANDBOX_AGENTS_ANSWERS = { project: "Allow for this project", once: "Allow once", deny: "Don’t allow" } as const;

/** `tool_name` of the card for a pull request that an agent in a sandbox wants to open. */
export const PULL_REQUEST_CREATE_TOOL = "kybern_pull_request_create";

export interface PullRequestCardInput {
  title: string;
  /** Markdown an agent wrote. */
  body: string;
  branch: string;
  base: string;
  draft: boolean;
}

export function pullRequestCardInput(approval: Pick<ApprovalRequest, "tool_name" | "input">): PullRequestCardInput | null {
  if (approval.tool_name !== PULL_REQUEST_CREATE_TOOL) return null;
  const input = approval.input as Record<string, unknown> | null;
  if (!input || typeof input !== "object" || typeof input.title !== "string" || typeof input.branch !== "string" || typeof input.base !== "string") return null;
  return { title: input.title, body: typeof input.body === "string" ? input.body.trim() : "", branch: input.branch, base: input.base, draft: input.draft === true };
}

export const pullRequestTitle = (input: Pick<PullRequestCardInput, "draft">): string => (input.draft ? "Open this draft pull request?" : "Open this pull request?");

/** The answers name what they do, like "Create file" on other cards; `short` stands beside the no on a phone, under the question. */
export const PULL_REQUEST_ANSWERS = { open: "Open pull request", short: "Open", deny: "Don’t open" } as const;

const BODY_LINES = 6;
const BODY_CHARACTERS = 420;
/** The body is worth folding away: more lines, or longer paragraphs, than fit beside the question. */
export const longPullRequestBody = (body: string): boolean => body.length > BODY_CHARACTERS || body.split("\n").length > BODY_LINES;

// ---- the line in the thread ----

/** There is something to show: agents at work in sandboxes. It goes when the last one ends. */
export const sandboxAgentsRunning = (summary: SandboxAgentsSummary | null | undefined): summary is SandboxAgentsSummary => !!summary && summary.running > 0;

/** The sandboxes that are on, which are the ones the price is for. */
export const awakeSandboxes = (summary: Pick<SandboxAgentsSummary, "sandboxes">): SandboxAgentsBox[] => summary.sandboxes.filter((box) => box.state !== "asleep" && box.state !== "gone");

/** "2 sandboxes · 5 agents". Without a sandbox yet, only the agents. */
export function sandboxAgentsLine(summary: Pick<SandboxAgentsSummary, "sandboxes" | "running">): string {
  const on = awakeSandboxes(summary).length;
  const agents = count(summary.running, "agent");
  return on ? `${boxes(on)} · ${agents}` : `${agents} starting in ${summary.running === 1 ? "a sandbox" : "sandboxes"}`;
}

/** "about $0.25 an hour"; `null` when the daemon can't tell. */
export function sandboxAgentsPrice(summary: Pick<SandboxAgentsSummary, "price_micros_per_hour" | "currency">): string | null {
  if (!summary.price_micros_per_hour) return null;
  const price = sandboxPrice(summary);
  return price && `about ${price}`;
}

type AgentThread = LineageThread & { id: ThreadId };

export interface SandboxAgentsGroup<T> {
  /** Absent for agents whose sandbox isn't there yet. */
  box?: SandboxAgentsBox;
  key: string;
  service?: string;
  /** What the sandbox is called, or the service when nobody named it. */
  title: string;
  /** Its agents at work, oldest first. */
  agents: T[];
}

/** An agent calls its only sandbox this when it doesn't think of a name. */
const UNNAMED = "main";

/** Its own name, as everywhere else. An older daemon only sends what the agent calls it. */
export function sandboxBoxTitle(box: Pick<SandboxAgentsBox, "name" | "label" | "service">): string {
  if (box.name) return box.name;
  const label = box.label?.trim();
  return label && label !== UNNAMED ? label : sandboxServiceName(box.service);
}

const worksInSandbox = (thread: AgentThread) => thread.delegation?.workspace === "sandbox" && thread.delegation.status === "running";

/**
 * The agents at work, by the sandbox they are in. `threads` are the ones a client knows; one it hasn't heard of yet is left out
 * until it has. A sandbox that is on without an agent at work stays, because it costs money too.
 */
export function groupSandboxAgents<T extends AgentThread>(summary: SandboxAgentsSummary, threads: ReadonlyMap<ThreadId, T>): SandboxAgentsGroup<T>[] {
  const placed = new Set<ThreadId>();
  const byStart = (a: T, b: T) => childStartedAt(a) - childStartedAt(b) || a.id.localeCompare(b.id);
  const groups: SandboxAgentsGroup<T>[] = awakeSandboxes(summary).map((box) => {
    const agents = box.agents.flatMap((id) => { placed.add(id); const thread = threads.get(id); return thread && worksInSandbox(thread) ? [thread] : []; });
    return { box, key: box.box_id, service: box.service, title: sandboxBoxTitle(box), agents: agents.sort(byStart) };
  });
  // Agents whose sandbox is still being made are in no box yet. Only those below this thread belong here.
  const below = (thread: T): boolean => {
    let parent = thread.parent_thread_id;
    for (let level = 0; parent && level < 16; level++) { if (parent === summary.thread_id) return true; parent = threads.get(parent)?.parent_thread_id; }
    return false;
  };
  const waiting = [...threads.values()].filter((thread) => !placed.has(thread.id) && worksInSandbox(thread) && below(thread)).sort(byStart);
  if (waiting.length) groups.push({ key: "starting", title: waiting.length === 1 ? "Starting a sandbox" : "Starting sandboxes", agents: waiting });
  return groups;
}

/** What "Stop all" did. Work is saved before an agent's sandbox goes to sleep, so nothing has to be confirmed first. */
export const sandboxAgentsStopped = (stopped: number): { title: string; body: string } => ({
  title: `${count(stopped, "agent")} stopped`,
  body: `${stopped === 1 ? "Its" : "Their"} work is saved. Sandboxes nobody else uses go to sleep.`,
});

// ---- settings ----

export const SANDBOX_AGENTS_PERMISSIONS: readonly { value: SandboxAgentsPermission; label: string }[] = [
  { value: "ask", label: "Ask" },
  { value: "allowed", label: "Allowed" },
  { value: "off", label: "Off" },
];

/** What the daemon uses for a limit nobody set. */
export const SANDBOX_AGENT_LIMITS: Readonly<Required<SandboxAgentSettings>> = { max_sandboxes: 5, max_cpus: 16, max_children: 12 };

// ---- tools ----

/** The daemon's own rule (`mcp_gateway/boxed.rs`, `on_the_internet`): a server that anybody can reach, not one of the person's network or tailnet. */
function onTheInternet(url: string): boolean {
  let host: string;
  try { host = new URL(url).hostname.toLowerCase().replace(/\.+$/, ""); } catch { return false; }
  if (!host.includes(".") || /\.(local|localhost|internal|intranet|private|corp|home|lan|home\.arpa|test|ts\.net)$/.test(host)) return false;
  const ip = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (!ip) return true;
  const [a, b] = [Number(ip[1]), Number(ip[2])];
  return !(a === 0 || a >= 224 || a === 10 || a === 127 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)));
}

/** Agents in sandboxes may use this server: what was chosen, else yes for one on the internet and no for everything here. */
export const serverInSandboxes = (server: Pick<McpServer, "in_sandboxes" | "transport">): boolean =>
  server.in_sandboxes ?? (server.transport.type === "http" && onTheInternet(server.transport.url));

/** The servers a sandbox thread's agent can have: the ones of its own computer that may be used from there. Another machine's never reach it. */
export const serversForSandbox = (list: McpServersListResult): McpServersListResult => ({ ...list, servers: list.servers.filter((entry) => serverInSandboxes(entry.server)), peers: [] });
