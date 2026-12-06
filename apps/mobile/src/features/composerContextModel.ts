// What Home's composer says about where a new thread runs: one quiet line above
// the input ("demo · ⑂ feature"), listing only what isn't the default. Pure, so
// the rules are tested without a device (tests/composer-context.test.mjs).
//
//   project    always (or the way to choose one / connect)
//   machine    only when there are two or more machines to choose from
//   workspace  only when the thread gets a worktree
//   branch     only a named base branch that isn't the current one

export type ContextPart =
  | { kind: "project"; text: string; set: boolean }
  | { kind: "machine"; text: string }
  | { kind: "workspace"; text: string }
  | { kind: "branch"; text: string };

export function composerContextParts({
  project,
  reachable,
  machine,
  canWorktree,
  worktree,
  branch,
  currentBranch,
}: {
  project?: string | null;
  /** A computer answers; without one the project part leads to Connect. */
  reachable: boolean;
  /** The chosen machine's name when there is a choice of machines, else null. */
  machine?: string | null;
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
  if (machine) parts.push({ kind: "machine", text: machine });
  if (canWorktree && worktree) parts.push({ kind: "workspace", text: "Worktree" });
  if (canWorktree && branch && branch !== currentBranch) parts.push({ kind: "branch", text: branch });
  return parts;
}
