// The project filter on Notes and Tasks: every project of the space, Global
// items only, or one project. Pure, so the rules are testable.

/** "all" (the space's projects and Global), "global", or a project id. */
export type ProjectScope = "all" | "global" | (string & {});

/**
 * The filter to apply: a project outside `projectIds` (another space, or gone)
 * falls back to "all". `pinned` is a project a link asked for, kept even when
 * it belongs to another space.
 */
export function resolveScope(
  value: ProjectScope,
  projectIds: readonly string[],
  pinned?: string,
): ProjectScope {
  if (value === "all" || value === "global") return value;
  return value === pinned || projectIds.includes(value) ? value : "all";
}

/** What the filter control reads: "All projects", "Global", or the project's name. */
export function scopeLabel(
  scope: ProjectScope,
  projects: readonly { id: string; name: string }[],
): string {
  if (scope === "all") return "All projects";
  if (scope === "global") return "Global";
  return projects.find((p) => p.id === scope)?.name ?? "Project";
}

/**
 * Projects grouped under their spaces, in the rail's order, for a menu with one
 * labelled section per space. Projects outside any known space (a computer
 * without spaces) form one unlabelled group, listed first.
 */
export function projectsBySpace<P extends { id: string; space_id?: string | null }, S extends { id: string; name: string; position: number }>(
  projects: readonly P[],
  spaces: readonly S[],
): { title?: string; projects: P[] }[] {
  const known = new Set(spaces.map((space) => space.id));
  const loose = projects.filter((project) => !project.space_id || !known.has(project.space_id));
  const groups: { title?: string; projects: P[] }[] = loose.length ? [{ projects: loose }] : [];
  for (const space of [...spaces].sort((a, b) => a.position - b.position)) {
    const inSpace = projects.filter((project) => project.space_id === space.id);
    if (inSpace.length) groups.push({ title: space.name, projects: inSpace });
  }
  return groups;
}
