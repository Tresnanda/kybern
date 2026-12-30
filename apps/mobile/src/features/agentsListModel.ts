// What the Agents & processes list shows, on every surface that lists a thread's
// runtime work (the Agents sheet, the `/tasks` page, the iPad inspector). Pure, so
// the rules are tested without a device (tests/agents-list.test.mjs).
//
// Processes: only live ones. A finished process (completed, failed, stopped) leaves
// every list and count, as on the desktop's composer tray, which lists
// `isActiveTask` runtime tasks only (`apps/gpuix/src/requests/Activity.tsx`); a
// failed command stays visible in its turn's work tree. With nothing running the
// Processes segment is hidden.
//
// Agents: running and needs-you agents first, always open; finished ones fold
// under a "Finished N ›" disclosure that starts closed.
import { childStartedAt } from "../../../../packages/kybern-client/src/delegations.ts";
import { groupSandboxAgents } from "../../../../packages/kybern-client/src/sandboxAgents.ts";
import { sandboxPrice } from "../../../../packages/kybern-client/src/sandboxes.ts";
import type { ThreadWait } from "../../../../packages/kybern-client/src/surfacedRequests.ts";
import { threadRow, type AgentRow, type AgentsModel } from "../state/agents.ts";
import type { SandboxAgentsSummary, Thread } from "../state/protocol";

export type AgentsSegment = "agents" | "processes";

/** The model with finished processes dropped; agent rows and counts are unchanged. */
export function liveProcessesOnly<M extends AgentsModel>(model: M): M {
  const processes = model.processes.filter((row) => row.active);
  if (processes.length === model.processes.length) return model;
  return { ...model, processes, runningProcesses: processes.length };
}

/** The segments to offer: Processes only while something runs; none at all when Agents would be alone. */
export function agentsSegments(model: Pick<AgentsModel, "agents" | "processes">): { value: AgentsSegment; count: number }[] {
  const running = model.processes.filter((row) => row.active).length;
  if (!running) return [];
  return [
    { value: "agents", count: model.agents.length },
    { value: "processes", count: running },
  ];
}

/** The segment actually shown: a requested Processes falls back to Agents once none run. */
export function shownSegment(model: Pick<AgentsModel, "processes">, requested: AgentsSegment): AgentsSegment {
  return requested === "processes" && model.processes.some((row) => row.active) ? "processes" : "agents";
}

/** Agents split into what stays open (working, waiting for you) and what folds (finished). */
export function agentSections(rows: readonly AgentRow[]): { live: AgentRow[]; finished: AgentRow[] } {
  return { live: rows.filter((row) => row.active), finished: rows.filter((row) => !row.active) };
}

/** One of a sandbox's agents: `state` is all its card says about it. */
export type BoxAgent = AgentRow & { state: string };
/** A sandbox and the agents in it. */
export type AgentBox = { key: string; service?: string; title: string; price: string | null; rows: BoxAgent[] };

/** "Working · 9m", "Needs approval", "Finished": what it does, and only of work how long. */
function boxAgentState(row: Pick<AgentRow, "phase" | "subtitle">, startedAt: number, now: number): string {
  const word = row.phase === "done" ? "Finished" : row.subtitle.split(" · ")[0]!;
  const minutes = Math.floor((now - startedAt) / 60_000);
  if (row.phase !== "working" || word === "Starting" || minutes < 1) return word;
  return `${word} · ${minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`}`;
}

const BOX_ORDER: Partial<Record<AgentRow["phase"], number>> = { waiting: 0, working: 1 };
/** Who waits on the reader first, then who works, then who is done; each in the order they came. */
const boxAgents = (rows: readonly BoxAgent[]): BoxAgent[] => [...rows].sort((a, b) => (BOX_ORDER[a.phase] ?? 2) - (BOX_ORDER[b.phase] ?? 2));

/** The cards of the Agents sheet: each sandbox with everyone who is in it, the finished ones included. */
export function agentBoxes(summary: SandboxAgentsSummary, threads: ReadonlyMap<string, Thread>, waits: ReadonlyMap<string, ThreadWait>, now: number): AgentBox[] {
  const placed = new Set<string>();
  const groups = groupSandboxAgents(summary, threads);
  // Prices beside each other have the same digits.
  const boxes = groups.flatMap(({ box }) => (box ? [box] : []));
  return groups.map(({ box, key, service, title, agents }) => {
    const done = (box?.agents ?? []).flatMap((id) => {
      const thread = threads.get(id);
      return thread && !agents.includes(thread) ? [thread] : [];
    });
    const rows = [...agents, ...done].flatMap((thread) => {
      if (placed.has(thread.id)) return [];
      placed.add(thread.id);
      const row = threadRow(thread, now, waits.get(thread.id));
      return [{ ...row, state: boxAgentState(row, childStartedAt(thread), now) }];
    });
    return { key, service, title, price: box ? sandboxPrice(box, boxes) : null, rows: boxAgents(rows) };
  });
}

/** Where the agents without a sandbox stand: those that wait on the reader, the working ones, the finished ones. An agent in a box is only there. */
export function agentGroups(rows: readonly AgentRow[], boxes: readonly AgentBox[]) {
  const boxed = new Set(boxes.flatMap((box) => box.rows.map((row) => row.key)));
  const { live, finished } = agentSections(rows.filter((row) => !boxed.has(row.key)));
  const waits = (row: AgentRow) => row.phase === "waiting";
  return { needsYou: live.filter(waits), working: live.filter((row) => !waits(row)), finished };
}

/** The agent to answer in the thread when its row is tapped; null for a row that opens. `asks`: the threads with an open request. */
export const answersHere = (row: AgentRow, asks: { has(id: string): boolean }): Thread["id"] | null =>
  row.phase === "waiting" && "thread" in row.target && asks.has(row.target.thread) ? row.target.thread : null;

/**
 * A row's subtitle split for the inbox anatomy: the status ("Done · 11m 03s") under
 * the title, the time ("14 min ago") trailing it. `agentsModel` ends a settled row's
 * subtitle with its age; a live row keeps its elapsed time in the status.
 */
export function rowParts(row: Pick<AgentRow, "subtitle" | "active">): { status: string; time: string } {
  if (row.active) return { status: row.subtitle, time: "" };
  const parts = row.subtitle.split(" · ");
  if (parts.length < 2) return { status: row.subtitle, time: "" };
  return { status: parts.slice(0, -1).join(" · "), time: parts.at(-1)! };
}
