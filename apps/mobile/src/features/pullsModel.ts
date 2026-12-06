// Which projects the Pull requests page lists, and when it may say there are
// none. Pure, so the rules run in tests (tests/pulls.test.mjs).
//
// The page reads every linked machine's merged lists, where a repository
// checked out on two machines is one project under the id of one instance
// (the machine the phone is at, else the first that has it). A thread on
// another machine names its own instance's id, so the thread menu's link
// ("Pull requests" for this project) is resolved to the listed id first;
// matching the raw id found nothing and showed "No GitHub projects".
import type { LogicalProject } from "../../../../packages/kybern-client/src/machineMerge.ts";
import type { Project } from "../../../../packages/kybern-client/src/types.ts";

/**
 * A project with pull requests: a group (its members have them), or a
 * repository whose `origin` is on GitHub. A daemon that hasn't reported the
 * repository's identity yet (older, or before its first Git refresh) is
 * trusted on `is_git`, so a GitHub project never goes missing.
 */
export function hasGitHubPulls(project: Pick<Project, "is_git" | "kind" | "repo">): boolean {
  if (project.kind === "group") return true;
  if (project.repo) return /^(?:[^/]*\.)?github\.com\//i.test(project.repo.remote ?? "");
  return project.is_git;
}

/**
 * The id the merged lists show for a project id from any machine: itself when
 * listed, else the listed instance of the same repository. Null when no
 * listed project is that repository.
 */
export function listedProjectId(
  projectId: string,
  projects: readonly Pick<Project, "id">[],
  logical: readonly Pick<LogicalProject, "instances">[],
): string | null {
  const listed = new Set(projects.map((p) => p.id));
  if (listed.has(projectId)) return projectId;
  const same = logical.find((l) => l.instances.some((i) => i.project.id === projectId));
  return same?.instances.find((i) => listed.has(i.project.id))?.project.id ?? null;
}

export type PullScope =
  /** The lists haven't answered yet: show progress, never "No GitHub projects". */
  | { kind: "loading" }
  /** The lists are in and hold no GitHub project. */
  | { kind: "none" }
  | { kind: "ready"; projects: Project[]; targets: Project[]; selected: Project | null };

/**
 * What the page lists. `listed` says the lists are a real read (the computer
 * the phone is at answered, or another machine's lists are in). A link to a
 * project that isn't a GitHub project here falls back to all of them.
 */
export function pullScope({
  projects,
  logical,
  projectId,
  listed,
}: {
  projects: readonly Project[];
  logical: readonly Pick<LogicalProject, "instances">[];
  projectId: string | null;
  listed: boolean;
}): PullScope {
  const github = projects.filter(hasGitHubPulls);
  if (!github.length) return listed ? { kind: "none" } : { kind: "loading" };
  const id = projectId ? listedProjectId(projectId, projects, logical) : null;
  const selected = (id && github.find((p) => p.id === id)) || null;
  return { kind: "ready", projects: github, targets: selected ? [selected] : github, selected };
}
