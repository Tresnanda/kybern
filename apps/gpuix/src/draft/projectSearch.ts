// The project pickers' rules as plain functions: what a query matches, in which order, and what tells two projects of one name apart.
import type { Project, Thread } from '../../../../packages/kybern-client/src/types.ts'

type Named = Pick<Project, 'id' | 'name' | 'path'>

/** Used last first, then by their newest thread (nothing is noted before the first use), then by name. */
export function orderByUse<P extends Named>(projects: readonly P[], uses: ReadonlyMap<string, number>, threads: readonly Pick<Thread, 'project_id' | 'updated_at'>[] = []): P[] {
  const newest = new Map<string, string>()
  for (const thread of threads) if (thread.updated_at > (newest.get(thread.project_id) ?? '')) newest.set(thread.project_id, thread.updated_at)
  return [...projects].sort((a, b) => (uses.get(b.id) ?? 0) - (uses.get(a.id) ?? 0)
    || (newest.get(b.id) ?? '').localeCompare(newest.get(a.id) ?? '')
    || a.name.localeCompare(b.name))
}

/** "my-app", "my_app" and "MyApp" are found as "my app". */
const words = (text: string) => text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().replace(/[\s\-_./\\]+/g, ' ').trim()
/** Every path of a computer starts with its home folder, so that part would match them all. */
const shortPath = (path: string) => path.replace(/\\/g, '/').replace(/^(?:[a-z]:)?\/(?:users|home)\/[^/]+/i, '~').toLowerCase()

/** 0 the name starts with it, 1 a word of the name does, 2 it is elsewhere in the name, 3 in the path; null when nowhere. */
export function matchRank(project: Pick<Project, 'name' | 'path'>, query: string): number | null {
  const typed = query.trim().toLowerCase()
  const name = project.name.toLowerCase(), spaced = words(project.name), wanted = words(query) || typed
  if (name.startsWith(typed) || spaced.startsWith(wanted)) return 0
  if (spaced.includes(` ${wanted}`)) return 1
  if (name.includes(typed) || spaced.includes(wanted)) return 2
  return shortPath(project.path).includes(typed.replace(/\\/g, '/')) ? 3 : null
}

/** The best matches first; equal ones keep the order they came in. */
export function searchProjects<P extends Named>(projects: readonly P[], query: string): P[] {
  return projects
    .flatMap((project) => { const rank = matchRank(project, query); return rank === null ? [] : [{ project, rank }] })
    .sort((a, b) => a.rank - b.rank)
    .map((hit) => hit.project)
}

/** Whether a query asks for the Free chat row. */
export function meansFreeChat(query: string): boolean {
  const wanted = words(query)
  return wanted.length > 1 && ['free chat', 'chat', 'no project'].some((name) => name.startsWith(wanted))
}

const folders = (path: string) => path.split(/[/\\]/).filter(Boolean).slice(0, -1)

/** What stands behind a name two projects share: the parent folder, else the machine, else as much of the path as it takes. */
export function projectHints(projects: readonly Named[], machineOf: (projectId: string) => string | undefined): Map<string, string> {
  const hints = new Map<string, string>()
  const byName = new Map<string, Named[]>()
  for (const project of projects) byName.set(project.name.toLowerCase(), [...(byName.get(project.name.toLowerCase()) ?? []), project])
  for (const same of byName.values()) {
    if (same.length < 2) continue
    const ways: ((project: Named) => string | undefined)[] = [
      (project) => folders(project.path).at(-1),
      (project) => machineOf(project.id),
      (project) => folders(project.path).slice(-2).join('/'),
    ]
    const way = ways.find((of) => { const found = same.map(of); return found.every(Boolean) && new Set(found).size === same.length })
    for (const project of same) hints.set(project.id, way?.(project) ?? project.path)
  }
  return hints
}
