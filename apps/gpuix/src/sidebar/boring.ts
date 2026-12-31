// The boring sidebar (Settings → Appearance, off by default), after T3 Code's: pinned threads on top, then a folder per project
// with one plain line per thread, and everything finished in one shelf at the end. No logos, machines, agents or connectors.
// `buildBoringRows` answers `buildRows` (`model.ts`) for it; rows draw plain where `plain` is set.
import { useSyncExternalStore } from 'react'
import { splitOlder } from '../../../../packages/kybern-client/src/older.ts'
import { pendingBadge, type ThreadPending } from '../../../../packages/kybern-client/src/threadAttention.ts'
import { FREE_CHAT_PROJECT_ID, isFreeChatProject, type Thread, type ThreadActivityState } from '../../../../packages/kybern-client/src/types.ts'
import { load, save } from '../shell/persist.ts'
import { emptyRow, shownThreads, spaceProjects, type Row, type SidebarInput } from './model.ts'

const KEY = 'kybern.sidebar.boring'
const listeners = new Set<() => void>()
let on: boolean | null = null
const read = () => (on ??= load<boolean>(KEY, false))

export function useBoringSidebar(): boolean {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }, read)
}
export function setBoringSidebar(next: boolean) {
  on = next
  save(KEY, next)
  for (const listener of listeners) listener()
}

/** Threads a folder shows before "Show N more". */
export const FOLDER_PREVIEW = 6
/** The finished shelf's key in `olderOpen`. */
export const SHELF = '__older'

export type PlainStatus = { word: string; tone: 'waiting' | 'failed' | 'working' | 'done' }

/** What stands where a plain row's age would: what the thread wants or does. Null when it rests. */
export function plainStatus(thread: Thread, activity: ThreadActivityState | undefined, unread: boolean, pending: ThreadPending | undefined): PlainStatus | null {
  const badge = pendingBadge(thread.status, pending)
  if (badge) return { word: badge === 'Pending approval' ? 'Approval' : badge, tone: 'waiting' }
  if (thread.status === 'running' || activity === 'working') return { word: 'Working', tone: 'working' }
  if (thread.status === 'failed') return { word: 'Failed', tone: 'failed' }
  if (activity === 'monitoring') return { word: 'Monitoring', tone: 'working' }
  return unread ? { word: 'Done', tone: 'done' } : null
}

/** One dot for the threads a folder hides, the most urgent first. */
export function folderTone(threads: readonly Thread[], nav: SidebarInput['nav']): PlainStatus['tone'] | null {
  const tones = new Set(threads.map((thread) => plainStatus(thread, nav.activity[thread.id], !!nav.unread[thread.id], nav.pending?.[thread.id])?.tone))
  return (['waiting', 'failed', 'working', 'done'] as const).find((tone) => tones.has(tone)) ?? null
}

/** The row that is open: an agent has no row of its own here, so the thread that started it stands for it. */
export function openRow(selectedId: string | null, children: Record<string, Thread>): string | null {
  let id = selectedId
  for (let hops = 0; id && children[id]?.parent_thread_id && hops < 16; hops++) id = children[id]!.parent_thread_id!
  return id
}

export function buildBoringRows(input: SidebarInput): Row[] {
  const { nav } = input
  const shown = shownThreads(input)
  const selected = openRow(input.selectedId, nav.children)
  const projects = spaceProjects(input)
  const inSpace = new Set(projects.map((project) => project.id))
  const rows: Row[] = []
  const line = (thread: Thread, pinned = false): Row => ({ kind: 'thread', key: thread.id, thread, depth: 0, childCount: 0, childrenOpen: false, nested: false, plain: pinned ? 'pinned' : 'line' })

  const listed = input.threads.filter((thread) => (!shown || shown.has(thread.id)) && (isFreeChatProject(thread.project_id) || inSpace.has(thread.project_id)))
  const pinned = listed.filter((thread) => thread.pinned && !thread.coordinator_project_id)
  for (const thread of pinned) rows.push(line(thread, true))
  rows.push({ kind: 'label', key: '__projects', ...(input.space?.name ? { text: input.space.name } : {}) })

  // A filter or the bell lists every match in its folder; otherwise finished threads go to the shelf.
  const rest = listed.filter((thread) => !pinned.includes(thread))
  const foldered = rest.filter((thread) => !isFreeChatProject(thread.project_id))
  const { recent, older } = shown ? { recent: foldered, older: [] as Thread[] } : splitOlder(foldered, nav)
  const free = rest.filter((thread) => isFreeChatProject(thread.project_id)).sort((a, b) => b.updated_at.localeCompare(a.updated_at))
  const used = new Set(input.threads.map((thread) => thread.project_id))

  let first = true
  const empty = emptyRow(input, shown, projects.length, free.length > 0, foldered.length > 0)
  if (empty) rows.push(empty)
  else projects.forEach((project, index) => {
    const all = recent.filter((thread) => thread.project_id === project.id)
    const threads = [...all.filter((thread) => thread.coordinator_project_id), ...all.filter((thread) => !thread.coordinator_project_id)]
    const drafting = !input.selectedId && input.draft?.projectId === project.id
    const gone = shown ? [] : input.goneCopies?.(project.id) ?? []
    // A project whose threads are all pinned or finished has nothing to list; one that never had a thread is still new.
    const fresh = !shown && !used.has(project.id) && !(input.omitted?.[project.id] ?? 0)
    if (!threads.length && !drafting && !gone.length && !fresh) return
    const open = shown ? true : !input.collapsed[project.id]
    const showAll = open && (!!shown || !!input.showAll[project.id])
    // The open thread stays listed, in a closed folder too.
    const listedHere = showAll ? threads : threads.filter((thread, i) => (open && i < FOLDER_PREVIEW) || thread.id === selected)
    const hidden = threads.filter((thread) => !listedHere.includes(thread))
    rows.push({
      kind: 'project', key: project.id, project, first, open, active: drafting, status: null, activity: undefined,
      hasDraft: Object.keys(nav.composerDrafts).some((key) => key.startsWith(`project:${project.id}:`)),
      canMoveUp: index > 0, canMoveDown: index < projects.length - 1,
      plain: { count: open ? 0 : hidden.length, tone: folderTone(hidden, nav) },
    })
    first = false
    if (open) for (const copy of gone) rows.push({ kind: 'gone-copy', key: `${project.id}:gone:${copy.machineId}`, project, copy })
    for (const thread of listedHere) rows.push(line(thread))
    if (open && !shown && threads.length > FOLDER_PREVIEW && (showAll || hidden.length > 0))
      rows.push({ kind: 'more', key: `${project.id}:more`, projectId: project.id, count: hidden.length, showAll, plain: true })
  })

  const freeDraft = !input.selectedId && !!input.draft && !input.draft.projectId
  if (free.length > 0 || (!nav.attentionFilter && freeDraft)) {
    const open = shown ? true : !input.collapsed[FREE_CHAT_PROJECT_ID]
    rows.push({ kind: 'recents', key: '__recents', open })
    for (const thread of free.filter((thread, i) => (open && i < FOLDER_PREVIEW) || thread.id === selected)) rows.push(line(thread))
  }

  const left = shown ? 0 : projects.reduce((sum, project) => sum + (input.omitted?.[project.id] ?? 0), 0)
  if (older.length + left > 0) {
    const open = !!nav.olderOpen?.[SHELF]
    rows.push({ kind: 'older', key: SHELF, projectId: SHELF, open, count: older.length + left })
    for (const thread of older) if (open || thread.id === selected) rows.push(line(thread))
    if (open && left > 0) rows.push({ kind: 'more', key: `${SHELF}:more`, projectId: SHELF, count: left, showAll: false, older: true, plain: true })
  }
  return rows
}
