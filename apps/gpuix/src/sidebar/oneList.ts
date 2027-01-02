// "Show threads in one list" (Settings → Appearance, off by default), after T3 Code's sidebar: every project's threads together,
// instead of a folder per project: the pinned ones, the ones at work, then the newest. Done ones wait in a shelf at the foot. T3
// shelves the ones at work too; the owner wants to see them. `buildListRows` answers `buildRows` (`model.ts`) for it; the rows are the
// same ones, with the project's name before where a thread runs.
import { useSyncExternalStore } from 'react'
import { inOlder, splitOlder } from '../../../../packages/kybern-client/src/older.ts'
import { visibleSubagentThreads, isChildThread } from '../../../../packages/kybern-client/src/subagents.ts'
import { pendingBadge } from '../../../../packages/kybern-client/src/threadAttention.ts'
import { nestedThreadRows } from '../../../../packages/kybern-client/src/threadRows.ts'
import { isFreeChatProject, type Thread } from '../../../../packages/kybern-client/src/types.ts'
import { getNav, setNav } from '../nav/store.ts'
import { load, save } from '../shell/persist.ts'
import { dismissedChildren, filterEmptyText, isFiltering, placeRows, shownThreads, spaceProjects, withTree, type Row, type SidebarInput } from './model.ts'

const KEY = 'kybern.sidebar.oneList'
const listeners = new Set<() => void>()
let on: boolean | null = null
const read = () => (on ??= load<boolean>(KEY, false))

export function useOneList(): boolean {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }, read)
}
export function setOneList(next: boolean) {
  on = next
  save(KEY, next)
  // Only the list filters by project; with folders a leftover one would hide the others.
  if (!next && getNav().filter.project) setNav({ filter: { ...getNav().filter, project: null } })
  for (const listener of listeners) listener()
}

/** The shelf's key, in `olderOpen` too. */
export const OLDER_SHELF = '__older'

/** The listed thread an agent works for, through its agents' agents. */
function rootOf(id: string | null, children: Record<string, Thread>): string | null {
  for (let hops = 0; id && children[id]?.parent_thread_id && hops < 16; hops++) id = children[id]!.parent_thread_id!
  return id
}

export function buildListRows(input: SidebarInput): Row[] {
  const { nav } = input
  const shown = shownThreads(input)
  const selected = rootOf(input.selectedId, nav.children)
  const projects = spaceProjects(input)
  const names = new Map(projects.map((project) => [project.id, project.name]))
  const rows: Row[] = [{ kind: 'label', key: '__projects', text: input.space?.name ?? 'Threads' }]
  if (!shown) for (const project of projects) for (const copy of input.goneCopies?.(project.id) ?? []) rows.push({ kind: 'gone-copy', key: `${project.id}:gone:${copy.machineId}`, project, copy })

  // One that waits for the reader isn't at work.
  const works = (thread: Thread) => !pendingBadge(thread.status, nav.pending?.[thread.id]) && (thread.status === 'running' || nav.activity[thread.id] === 'working')
  const threads = input.threads.filter((thread) => (!shown || shown.has(thread.id)) && (isFreeChatProject(thread.project_id) || names.has(thread.project_id)))
    .map((thread) => ({ thread, rank: thread.pinned ? 0 : works(thread) ? 1 : 2 }))
    // Every step of an agent makes its thread the newest, so the ones at work keep to when they were made, or they would trade places.
    .sort((a, b) => a.rank - b.rank || (a.rank === 1 ? b.thread.created_at.localeCompare(a.thread.created_at) : b.thread.updated_at.localeCompare(a.thread.updated_at)))
    .map(({ thread }) => thread)
  // A filter or the bell lists every match together.
  const { recent, older } = shown ? { recent: threads, older: [] as Thread[] } : splitOlder(threads, nav)
  const left = shown ? 0 : projects.reduce((sum, project) => sum + (input.omitted?.[project.id] ?? 0), 0)

  const agents = visibleSubagentThreads(Object.values(nav.children), { selectedId: input.selectedId, dismissed: dismissedChildren(nav, input.selectedId), now: input.now })
  const parents = new Set(agents.map((agent) => agent.parent_thread_id))
  const nameOf = (thread: Thread) => names.get(thread.project_id) ?? 'No project'
  const add = (list: readonly Thread[]) => {
    const ids = new Set(list.map((thread) => thread.id))
    for (const { thread, depth, childCount, open } of nestedThreadRows([...list, ...agents.filter((agent) => ids.has(rootOf(agent.id, nav.children)!))], input.expanded, input.selectedId ?? undefined, (thread) => parents.has(thread.id)))
      rows.push(isChildThread(thread)
        ? { kind: 'child', project: nameOf(thread), key: thread.id, thread, depth, childCount, childrenOpen: open }
        : { kind: 'thread', key: thread.id, thread, depth, childCount, childrenOpen: open, nested: true, project: nameOf(thread), ...(inOlder(thread, nav) ? { done: true } : {}) })
  }

  if (projects.length === 0 && (input.space?.id ?? null) !== null) rows.push({ kind: 'empty-space', key: '__empty-space', onlySpace: (input.space?.count ?? 0) < 2 })
  else if (projects.length === 0 && !threads.length) rows.push({ kind: 'message', key: '__none', text: 'No projects yet. Add a folder to see its threads here.' })
  else if (shown && !threads.length)
    rows.push(isFiltering(nav.filter) ? { kind: 'message', key: '__filtered', text: `${filterEmptyText(nav.filter)}.`, clearFilter: true } : { kind: 'message', key: '__caught-up', text: "You're all caught up. No threads need attention." })
  add(recent)
  const open = !!nav.olderOpen?.[OLDER_SHELF]
  if (older.length + left > 0) {
    rows.push({ kind: 'shelf', key: OLDER_SHELF, title: 'Done', count: older.length + left, open })
    // Closed, it still lists the open thread, so that never leaves the reader's sight.
    add(open ? older : older.filter((thread) => thread.id === selected))
  }
  if (left > 0 && open) rows.push({ kind: 'more', key: `${OLDER_SHELF}:more`, projectId: OLDER_SHELF, count: left, showAll: false, older: true })
  if (input.places) placeRows(rows, input.places)
  return withTree(rows)
}
