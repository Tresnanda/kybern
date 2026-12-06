// What Home's composer says about where a new thread runs: one line above the
// input with three parts, each its own picker. Pure, so the rules are tested
// without a device (tests/composer-context.test.mjs).
//
//   project    always (or the way to choose one / connect)
//   machine    with two or more machines to choose from; one machine needs no choice
//   workspace  for a git project: "This checkout" or "New worktree", with the
//              base branch when a worktree starts from one that isn't current
//
// All three fit a 360 pt phone at once, so each capsule shows a `short` face
// ("Local", "Worktree", "MacBook") and keeps the full name for the menu and
// the screen reader.
import { shortMachineName } from "../../../../packages/kybern-client/src/forkMachine.ts";

export type ContextPart =
  | { kind: "project"; text: string; set: boolean }
  | { kind: "machine"; text: string; short: string }
  | { kind: "workspace"; text: string; short: string; worktree: boolean; branch: string | null };

export const THIS_CHECKOUT = "This checkout";
export const NEW_WORKTREE = "New worktree";

/** Words that name the kind of computer, which is what tells two of one person's machines apart. */
const DEVICE_WORD = /^(macbook|imac|mac|mini|studio|pc|laptop|desktop|workstation|thinkpad|surface|xps|ipad|server|nuc|tower)$/i;

/**
 * A machine's name short enough for its context capsule: the device word when
 * the name has one ("Treshnandas-MacBook-Pro" → "MacBook", "Sam's Mac mini" →
 * "Mac"), else the first word without a possessive ("satyamas.tail1.ts.net" →
 * "satyamas", "Treshnanda's Workstation" → "Workstation"). The full name stays
 * in the menu and the spoken label.
 */
export function capsuleMachineName(name: string | null | undefined): string {
  const full = shortMachineName(name);
  const words = full.split(/[\s\-_.]+/).filter(Boolean).map((word) => word.replace(/['’]s$/i, ""));
  const device = words.find((word) => DEVICE_WORD.test(word));
  if (device) return device;
  // Longer than the capsule allows, the capsule's width cuts it with an ellipsis.
  return words[0] ?? full;
}

export function composerContextParts({
  project,
  reachable,
  machine,
  machines,
  canWorktree,
  worktree,
  branch,
  currentBranch,
}: {
  project?: string | null;
  /** A computer answers; without one the project part leads to Connect. */
  reachable: boolean;
  /** The name of the machine the thread runs on, when known. */
  machine?: string | null;
  /** How many machines the phone knows; the machine part shows from two. */
  machines: number;
  /** The project can take a worktree (a git project). */
  canWorktree: boolean;
  worktree: boolean;
  /** The base branch the reader picked; empty means the current branch. */
  branch?: string | null;
  /** The checkout's current branch, when known. */
  currentBranch?: string | null;
}): ContextPart[] {
  const parts: ContextPart[] = [
    {
      kind: "project",
      text: project || (reachable ? "Choose a project" : "Connect your computer"),
      set: !!project,
    },
  ];
  if (!reachable || !project) return parts;
  if (machine && machines >= 2) parts.push({ kind: "machine", text: machine, short: capsuleMachineName(machine) });
  if (canWorktree)
    parts.push({
      kind: "workspace",
      text: worktree ? NEW_WORKTREE : THIS_CHECKOUT,
      short: worktree ? "Worktree" : "Local",
      worktree,
      branch: worktree && branch && branch !== currentBranch ? branch : null,
    });
  return parts;
}
