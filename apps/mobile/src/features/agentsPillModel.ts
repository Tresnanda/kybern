// The Agents button on the thread's Files · Terminal · Agents capsule: what it draws
// and says. Pure, so the rules are tested without a device (tests/agents-pill.test.mjs).
//
// The harness rule mirrors the desktop's delegated-agents badge
// (`apps/gpuix/src/shared/lib/launchHarnesses.ts`): distinct harnesses in the order
// they first appear, a harness without a logo counts once as the generic mark. The
// phone shows up to three logos (the desktop's 24 px badge fits two) and "+N" for
// the rest.
import { providerDisplayName } from "../../../../packages/kybern-client/src/types.ts";

export const MAX_PILL_MARKS = 3;

/** A delegated agent or subagent, as far as the pill cares. */
export type PillChild = { kind: string | null | undefined; running: boolean };

export type AgentsPill = {
  /** Logos front to back; `null` is the generic agent mark. Empty: the plain agents icon. */
  marks: (string | null)[];
  /** Distinct harnesses beyond `marks`. */
  more: number;
  /** Something is working: a child agent or a background process. */
  running: boolean;
  /** The button's accessible name. */
  label: string;
};

/** Distinct harnesses in first-appearance order; a kind without a logo is `null`, counted once. */
export function pillHarnesses(kinds: readonly (string | null | undefined)[], hasMark: (kind: string) => boolean): (string | null)[] {
  const seen: (string | null)[] = [];
  for (const raw of kinds) {
    const kind = raw && hasMark(raw) ? raw : null;
    if (!seen.includes(kind)) seen.push(kind);
  }
  return seen;
}

const names = (items: readonly string[]) =>
  items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

export function agentsPill({
  children,
  activeTasks,
  waiting,
  hasMark,
}: {
  children: readonly PillChild[];
  /** Background processes and agent tasks still running in this thread. */
  activeTasks: number;
  /** Messages held for the user (the badge's count). */
  waiting: number;
  hasMark: (kind: string) => boolean;
}): AgentsPill {
  const all = pillHarnesses(children.map((child) => child.kind), hasMark);
  const marks = all.slice(0, MAX_PILL_MARKS);
  const runningChildren = children.filter((child) => child.running).length;
  const running = runningChildren > 0 || activeTasks > 0;
  const harnesses = pillHarnesses(children.map((child) => child.kind), () => true).map((kind) => (kind ? providerDisplayName(kind) : "other agents"));
  const parts = [
    children.length
      ? `${children.length} ${children.length === 1 ? "agent" : "agents"}, ${names(harnesses)}`
      : "No agents yet",
    runningChildren ? `${runningChildren} working` : activeTasks ? `${activeTasks} ${activeTasks === 1 ? "process" : "processes"} running` : "",
    waiting ? `${waiting} ${waiting === 1 ? "message" : "messages"} waiting for you` : "",
  ].filter(Boolean);
  return { marks, more: all.length - marks.length, running, label: `Open agents. ${parts.join(". ")}` };
}

/** The stack's geometry: 20 pt plates overlapping by 40 % (8 pt), each ringed in the capsule's colour. */
export const PILL_MARK = { plate: 20, logo: 12, step: 12, ring: 1.5 } as const;

/** Width of a stack of `count` plates. */
export const stackWidth = (count: number) => (count <= 0 ? 0 : PILL_MARK.plate + PILL_MARK.step * (count - 1));
