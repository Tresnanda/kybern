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
import type { AgentRow, AgentsModel } from "../state/agents";
import type { Thread } from "../state/protocol";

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

/** Agents under the sandbox they work in. */
export type AgentBox = { key: string; service?: string; title: string; rows: AgentRow[] };

/**
 * Where each agent stands: those that wait on the reader first, wherever they work; then the working ones, those in a sandbox
 * under it (`boxes`). A sandbox that is on stays without a working agent, because it costs money too; the heading for the ones
 * still being made goes with its last agent.
 */
export function agentGroups(rows: readonly AgentRow[], boxes: readonly AgentBox[]) {
  const boxed = new Map(boxes.flatMap((box) => box.rows.map((row) => [row.key, row] as const)));
  const { live, finished } = agentSections(rows.filter((row) => !boxed.has(row.key)));
  const waits = (row: AgentRow) => row.phase === "waiting";
  return {
    needsYou: [...live.filter(waits), ...[...boxed.values()].filter(waits)],
    working: live.filter((row) => !waits(row)),
    boxes: boxes.flatMap((box) => {
      const left = box.rows.filter((row) => !waits(row));
      return left.length || box.service || !box.rows.length ? [{ ...box, rows: left }] : [];
    }),
    finished,
  };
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
