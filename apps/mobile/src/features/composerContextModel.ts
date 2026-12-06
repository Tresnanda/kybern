// What Home's composer says about where a new thread runs: one line above the
// input with three parts, each its own picker. Pure, so the rules are tested
// without a device (tests/composer-context.test.mjs).
//
//   project    always (or the way to choose one / connect)
//   machine    with two or more machines to choose from; one machine needs no choice
//   workspace  for a git project: "This checkout" or "New worktree", with the
//              base branch when a worktree starts from one that isn't current

export type ContextPart =
  | { kind: "project"; text: string; set: boolean }
  | { kind: "machine"; text: string }
  | { kind: "workspace"; text: string; worktree: boolean; branch: string | null };

export const THIS_CHECKOUT = "This checkout";
export const NEW_WORKTREE = "New worktree";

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
  if (machine && machines >= 2) parts.push({ kind: "machine", text: machine });
  if (canWorktree)
    parts.push({
      kind: "workspace",
      text: worktree ? NEW_WORKTREE : THIS_CHECKOUT,
      worktree,
      branch: worktree && branch && branch !== currentBranch ? branch : null,
    });
  return parts;
}
