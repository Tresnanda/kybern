// "Show threads in one list" (Settings → Appearance, off by default), after T3 Code's sidebar: every project's threads together,
// pinned first and then the newest, instead of a folder per project. Threads at work and finished ones wait in two shelves at the
// foot, so what is left is what the reader can act on. `buildListRows` answers `buildRows` (`model.ts`) for it, and
// `ListRow.tsx` draws the rows.
import { useSyncExternalStore } from 'react'
import { isChildWorking } from '../../../../packages/kybern-client/src/delegations.ts'
import { splitOlder } from '../../../../packages/kybern-client/src/older.ts'
import { pendingBadge, type ThreadPending } from '../../../../packages/kybern-client/src/threadAttention.ts'
import { isFreeChatProject, type Project, type Thread, type ThreadActivityState } from '../../../../packages/kybern-client/src/types.ts'
import type { UiHue } from '../../../../packages/kybern-client/src/ui/hues.ts'
import { getNav, setNav } from '../nav/store.ts'
import { load, save } from '../shell/persist.ts'
import { filterEmptyText, isFiltering, shownThreads, spaceProjects, type Row, type SidebarInput } from './model.ts'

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

/** The shelves' keys, in `olderOpen` too. */
export const WORKING_SHELF = '__working'
export const OLDER_SHELF = '__older'

export type ListStatus = { word: string; tone: 'waiting' | 'failed' | 'working' | 'done' }

/** What stands where a row's age would: what the thread wants of the reader, then what it does. Null when it rests. */
export function listStatus(thread: Thread, activity: ThreadActivityState | undefined, unread: boolean, pending: ThreadPending | undefined): ListStatus | null {
  const badge = pendingBadge(thread.status, pending)
  if (badge) return { word: badge === 'Pending approval' ? 'Approval' : badge === 'Needs input' ? 'Input' : badge, tone: 'waiting' }
  if (thread.status === 'running' || activity === 'working') return { word: 'Working', tone: 'working' }
  if (thread.status === 'failed') return { word: 'Failed', tone: 'failed' }
  if (activity === 'monitoring') return { word: 'Monitoring', tone: 'working' }
  return unread ? { word: 'Done', tone: 'done' } : null
}

/** The row that is open: an agent has no row here, so the thread that started it stands for it. */
export function openRow(selectedId: string | null, children: Record<string, Thread>): string | null {
  let id = selectedId
  for (let hops = 0; id && children[id]?.parent_thread_id && hops < 16; hops++) id = children[id]!.parent_thread_id!
  return id
}

/** How many of a thread's agents are at work, its agents' own included. */
export function agentsAtWork(threadId: string, children: Record<string, Thread>): number {
  return Object.values(children).filter((child) => isChildWorking(child) && openRow(child.id, children) === threadId).length
}

/** Red and green say failed and done here, so no project wears them. */
const HUES: readonly UiHue[] = ['orange', 'violet', 'blue', 'pink', 'teal', 'amber']
/** Each project's colour, by age, so a new project or a new order changes no other's. */
export function projectHues(projects: readonly Project[]): Map<string, UiHue> {
  const oldest = [...projects].sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? '') || a.id.localeCompare(b.id))
  return new Map(oldest.map((project, i) => [project.id, HUES[i % HUES.length]!]))
}

export function buildListRows(input: SidebarInput): Row[] {
  const { nav } = input
  const shown = shownThreads(input)
  const selected = openRow(input.selectedId, nav.children)
  const projects = spaceProjects(input)
  const inSpace = new Set(projects.map((project) => project.id))
  const placed = (thread: Thread) => !!input.places && (input.places.several || input.places.of(thread) !== 'here')
  const row = (thread: Thread, card: 'full' | 'slim' = 'full'): Row => ({ kind: 'thread', key: thread.id, thread, depth: 0, childCount: 0, childrenOpen: false, nested: false, card, placed: card === 'full' && placed(thread) })
  const rows: Row[] = [{ kind: 'label', key: '__projects', text: input.space?.name ?? 'Threads' }]
  if (!shown) for (const project of projects) for (const copy of input.goneCopies?.(project.id) ?? []) rows.push({ kind: 'gone-copy', key: `${project.id}:gone:${copy.machineId}`, project, copy })

  const threads = input.threads.filter((thread) => (!shown || shown.has(thread.id)) && (isFreeChatProject(thread.project_id) || inSpace.has(thread.project_id)))
    .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updated_at.localeCompare(a.updated_at))
  // A filter or the bell lists every match together.
  const { recent, older } = shown ? { recent: threads, older: [] as Thread[] } : splitOlder(threads, nav)
  const works = (thread: Thread) => !shown && !thread.pinned && listStatus(thread, nav.activity[thread.id], false, nav.pending?.[thread.id])?.word === 'Working'
  const working = recent.filter(works)
  const list = recent.filter((thread) => !works(thread))
  const left = shown ? 0 : projects.reduce((sum, project) => sum + (input.omitted?.[project.id] ?? 0), 0)

  if (projects.length === 0 && (input.space?.id ?? null) !== null) rows.push({ kind: 'empty-space', key: '__empty-space', onlySpace: (input.space?.count ?? 0) < 2 })
  else if (projects.length === 0 && !threads.length) rows.push({ kind: 'message', key: '__none', text: 'No projects yet. Add a folder to see its threads here.' })
  else if (shown && !threads.length)
    rows.push(isFiltering(nav.filter) ? { kind: 'message', key: '__filtered', text: `${filterEmptyText(nav.filter)}.`, clearFilter: true } : { kind: 'message', key: '__caught-up', text: "You're all caught up. No threads need attention." })
  for (const thread of list) rows.push(row(thread))

  // A closed shelf still lists the open thread, so it never leaves the reader's sight.
  if (working.length) {
    const open = !!nav.olderOpen?.[WORKING_SHELF]
    rows.push({ kind: 'shelf', key: WORKING_SHELF, title: 'Working', count: working.length, open })
    for (const thread of working) if (open || thread.id === selected) rows.push(row(thread))
  }
  if (older.length + left > 0) {
    const open = !!nav.olderOpen?.[OLDER_SHELF]
    rows.push({ kind: 'shelf', key: OLDER_SHELF, title: 'Older', count: older.length + left, open })
    for (const thread of older) if (open || thread.id === selected) rows.push(row(thread, 'slim'))
    if (open && left > 0) rows.push({ kind: 'more', key: `${OLDER_SHELF}:more`, projectId: OLDER_SHELF, count: left, showAll: false, older: true })
  }
  return rows
}
