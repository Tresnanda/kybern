// When the person last opened or wrote in a thread of each project. New chat starts in the newest one and the project pickers list
// them in this order. It is noted here, by what the person does in this window, because a thread's `updated_at` also moves while
// agents work on their own. Kept with the sidebar's preferences (`nav/live.ts`), so it survives a restart.
import { orderProjects } from '@/state/sidebarOrganize'
import { isFreeChatProject, type Project, type Thread } from '../../../../packages/kybern-client/src/types.ts'
import { machineHub } from '../machines/index.ts'
import { currentSpaceId, scopedProjects } from '../spaces/current.ts'
import { getState } from '../state.ts'
import { getNav, setNav } from './store.ts'

/** Milliseconds by project id, as the project was listed at the time. */
export type ProjectUses = Record<string, number>

const LIMIT = 200

export function noteProjectUse(projectId: string | null | undefined) {
  if (!projectId || isFreeChatProject(projectId)) return
  const newest = Object.entries({ ...getNav().projectUses, [projectId]: Date.now() }).sort((a, b) => b[1] - a[1]).slice(0, LIMIT)
  setNav({ projectUses: Object.fromEntries(newest) })
}

/** False while the thread's project is not known: another machine's lists can arrive after the thread opened. */
export function noteThreadUse(threadId: string): boolean {
  const s = getState()
  const thread = s.threads.find((item) => item.id === threadId) ?? getNav().children[threadId] ?? (s.open.thread?.id === threadId ? s.open.thread : undefined)
  if (!thread) return false
  noteProjectUse(thread.project_id)
  return true
}

/** The uses by the id a project is listed under now. A project on several machines is listed as the copy on this one, so its id
 *  changes when it is added here or removed. `copies` names every id one project goes by. */
export function listedUses(uses: ProjectUses, listed: ReadonlySet<string>, copies: (projectId: string) => readonly string[]): Map<string, number> {
  const result = new Map<string, number>()
  for (const [id, at] of Object.entries(uses)) {
    const shown = listed.has(id) ? id : copies(id).find((copy) => listed.has(copy))
    if (shown && at > (result.get(shown) ?? 0)) result.set(shown, at)
  }
  return result
}

function copiesOf(projectId: string): readonly string[] {
  const hub = machineHub()
  if (hub.machineCount <= 1) return []
  return hub.view().projects.find((logical) => logical.instances.some((copy) => copy.project.id === projectId))?.instances.map((copy) => copy.project.id) ?? []
}

export const usesOf = (projects: readonly Project[]) => listedUses(getNav().projectUses, new Set(projects.map((project) => project.id)), copiesOf)

/** The one used last, else the one with the newest thread, else the first in the sidebar's order. */
export function pickNewChatProject(projects: readonly Project[], threads: readonly Thread[], uses: ReadonlyMap<string, number>, order: readonly string[]): string | undefined {
  let used: string | undefined
  for (const project of projects) if (uses.has(project.id) && (used === undefined || uses.get(project.id)! > uses.get(used)!)) used = project.id
  if (used) return used
  const here = new Set(projects.map((project) => project.id))
  let newest: Thread | undefined
  for (const thread of threads) if (here.has(thread.project_id) && (!newest || thread.updated_at > newest.updated_at)) newest = thread
  return newest?.project_id ?? orderProjects(projects, order)[0]?.id
}

/** The project a new chat starts in, in the active space; undefined when the space has none. */
export function newChatProject(): string | undefined {
  const { projects, threads } = getState()
  const here = scopedProjects(projects, currentSpaceId()).filter((project) => !isFreeChatProject(project.id))
  return pickNewChatProject(here, threads, usesOf(here), getNav().projectOrder)
}
