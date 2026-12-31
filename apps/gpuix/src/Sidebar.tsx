// Home's sidebar: New chat, Search and Resume session (`sidebar/Nav.tsx`), then projects with their threads and Recents. Rows are
// 30px with an 8px radius, a thread's 46px with where it runs under its title (`sidebar/rowStyle.ts`).
//
// Native virtualization bounds paint; height-correct slots also bound rich
// React mounts while keeping logical row identities and scroll anchors.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { EDGE_FADE } from './native/local-build.ts'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { observeElementBounds } from './native/layout.ts'
import { SidebarWindow, type SidebarWindowEntry } from './sidebar/Window.tsx'
import { getNav, setNav, useNav } from './nav/store.ts'
import { filterByMachine } from './sidebar/MachineFilter.tsx'
import { SidebarNav } from './sidebar/Nav.tsx'
import { buildRows, spaceProjects, type Row, type SidebarInput } from './sidebar/model.ts'
import { agentsAtWork, buildListRows, OLDER_SHELF, openRow, projectHues, useOneList } from './sidebar/oneList.ts'
import { useListPulls } from './sidebar/listPulls.ts'
import { ListRow, ShelfRow } from './sidebar/ListRow.tsx'
import { BlockRow, inProjectBlock, setReorderContext } from './sidebar/reorder.tsx'
import { DisclosureGroup, diffRows, liveGroups, markDisclosure, withGroups, rowHeight, type Group } from './sidebar/motion.tsx'
import { Rise } from './motion/kit.tsx'
import { ARRIVAL_LEAD, TreeMotion, TreeRise, type TreeMotionState } from './tree/Tree.tsx'
import {
  ChildRow,
  CreateCoordinatorRow,
  EmptySpaceRow,
  MessageRow,
  MoreRow,
  NoThreadsRow,
  GoneCopyRow,
  OlderRow,
  ArchivedRow,
  ProjectHeader,
  RecentsHeader,
  rowPhase,
  SectionLabel,
  ThreadRow,
} from './sidebar/rows.tsx'
import { getState, goneCopiesOf, loadMoreThreads, machinesOfProject, prefetchVisible, useApp, type StateThread } from './state.ts'
import { placeOf } from './machines/ThreadMachine.tsx'
import type { ThreadPlace } from '../../../packages/kybern-client/src/threadPlace.ts'
import { hasMachine, machineHub, useMachines } from './machines/index.ts'
import { withoutMovedCopies } from './machines/merged.ts'
import { inCurrentSpace, useCurrentSpace } from './spaces/current.ts'
import { useSpaces } from './spaces/store.ts'
import { isFreeChatProject, type Project, type Thread } from '../../../packages/kybern-client/src/types.ts'

/** `useState(() => !isLaunching())` (`views/Sidebar.tsx`): the list's first appearance at launch is plain; a surface mounted later, by its button, enters. */
const LAUNCH_MS = 3000
const surfaceEnters = () => performance.now() > LAUNCH_MS && !getNav().keyboardNav && !getNav().panelInstant

const placeKey = (place: ThreadPlace) => place.kind === 'machine' ? place.machineId : place.kind === 'sandbox' ? `sandbox:${place.service ?? ''}` : 'here'

export function Sidebar() {
  const allProjects = useApp((s) => s.projects)
  const allThreads = useApp((s) => withoutMovedCopies(s.threads, hasMachine))
  const chosen = useNav((s) => s.machineFilter)
  const machines = useMachines()
  // The "All machines" filter: one machine's threads, and the projects with a checkout there. A machine that is gone counts as all; with no filter these are the app's own arrays.
  const machineFilter = chosen && machines.some((machine) => machine.machineId === chosen) ? chosen : null
  const { projects, threads } = useMemo(() => filterByMachine(allProjects, allThreads, machineFilter, machineHub().localMachineId, machinesOfProject, isFreeChatProject), [allProjects, allThreads, machineFilter])
  const selectedId = useApp((s) => s.selectedId)
  const draft = useApp((s) => s.draft)
  const page = useNav((s) => s.page)
  const collapsed = useApp((s) => s.collapsed)
  const children = useNav((s) => s.children)
  const activity = useNav((s) => s.activity)
  const unread = useNav((s) => s.unread)
  const dismissed = useNav((s) => s.dismissed)
  const filter = useNav((s) => s.filter)
  const attentionFilter = useNav((s) => s.attentionFilter)
  const attentionDismissals = useNav((s) => s.attentionDismissals)
  const projectOrder = useNav((s) => s.projectOrder)
  const composerDrafts = useNav((s) => s.composerDrafts)
  const olderOpen = useNav((s) => s.olderOpen)
  const archivedCounts = useApp((s) => s.archivedCounts)
  const space = useCurrentSpace()
  const spaceCount = useSpaces((s) => s.spaces.length)
  const [showAll, setShowAll] = useState<Record<string, boolean>>({})
  const omitted = useApp((s) => s.omitted)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})

  const oneList = useOneList()
  // One list sorts by what threads wait for; with folders each row reads this itself.
  const pending = useNav((s) => (oneList ? s.pending : undefined))
  const onHome = page === 'home'
  const rows = useMemo(
    () => {
      const input: SidebarInput = {
        projects,
        threads,
        selectedId: onHome ? selectedId : null,
        draft: onHome && !selectedId ? draft : null,
        collapsed,
        showAll,
        omitted,
        expanded,
        nav: { children, activity, unread, dismissed, filter, attentionFilter, projectOrder, composerDrafts, attentionDismissals, olderOpen, ...(pending ? { pending } : {}) },
        archivedCounts,
        goneCopies: goneCopiesOf,
        places: { several: machines.length > 1 && !machineFilter, of: (thread) => placeKey(placeOf(thread as StateThread)) },
        now: Date.now(),
        space: { id: space?.id ?? null, name: space && spaceCount >= 2 ? space.name : null, count: spaceCount },
      }
      return oneList ? buildListRows(input) : buildRows(input)
    },
    [oneList, pending, space, spaceCount, projects, threads, selectedId, draft, onHome, collapsed, showAll, omitted, expanded, children, activity, unread, dismissed, filter, attentionFilter, projectOrder, composerDrafts, attentionDismissals, olderOpen, archivedCounts, machines.length > 1, machineFilter],
  )
  const toggleChildren = useCallback((id: string, open: boolean) => {
    markDisclosure()
    setExpanded((v) => ({ ...v, [id]: open }))
  }, [])
  const toggleOlder = useCallback((id: string) => {
    markDisclosure()
    const open = { ...getNav().olderOpen }
    if (open[id]) delete open[id]
    else open[id] = true
    setNav({ olderOpen: open })
  }, [])
  const loadOlder = useCallback((id: string) => {
    // The one list's shelf is every project's: each loads its next ones.
    const ids = id === OLDER_SHELF ? Object.keys(getState().omitted).filter((project) => inCurrentSpace(project)) : [id]
    for (const project of ids) void loadMoreThreads(project).catch((e) => console.error('[sidebar] Unable to load more threads:', e))
  }, [])
  const toggleMore = useCallback((id: string) => {
    markDisclosure()
    // Rows the bounded list left out load first; the project then stays open.
    if ((getState().omitted[id] ?? 0) > 0) {
      setShowAll((v) => ({ ...v, [id]: true }))
      void loadMoreThreads(id).catch((e) => console.error('[sidebar] Unable to load more threads:', e))
      return
    }
    setShowAll((v) => ({ ...v, [id]: !v[id] }))
  }, [])
  const freeDraftSelected = onHome && !selectedId && !draft.projectId
  // The thread rows on screen get their first page fetched ahead (at most 6, two at a time; `state.ts`).
  const threadRows = useRef(new Map<string, StateThread>())
  threadRows.current = new Map(rows.flatMap((row) => (row.kind === 'thread' || row.kind === 'child' ? [[row.key, row.thread as StateThread]] : [])))
  const onVisibleRows = useCallback((keys: readonly string[]) => {
    prefetchVisible(keys.flatMap((key) => { const thread = threadRows.current.get(key); return thread ? [thread] : [] }))
  }, [])

  // Rows a disclosure adds or removes travel as one block for the tween; rows
  // for threads that just appeared rise in. Adjusted during render (not in an
  // effect) so the first frame of the change is already the animated one.
  const [seen, setSeen] = useState(rows)
  const [groups, setGroups] = useState<Group[]>([])
  const [risen, setRisen] = useState<ReadonlySet<string>>(() => new Set())
  if (seen !== rows) {
    setSeen(rows)
    const change = diffRows(seen, rows)
    const kept = liveGroups(groups, rows)
    if (change.groups.length || kept.length !== groups.length) setGroups([...kept, ...change.groups])
    const keys = new Set(rows.map((r) => r.key))
    const stillRisen = [...risen].filter((k) => keys.has(k))
    if (change.risen.length || stillRisen.length !== risen.size) setRisen(new Set([...stillRisen, ...change.risen]))
  }
  const finish = useCallback((id: number) => setGroups((gs) => gs.filter((g) => g.id !== id)), [])
  const [listNode, setListNode] = useState<PublicInstance | null>(null)
  const [boxNode, setBoxNode] = useState<PublicInstance | null>(null)
  setReorderContext(rows, listNode, boxNode)
  const pulls = useListPulls(threads, oneList)
  const byId = useMemo(() => new Map(projects.map((project) => [project.id, project])), [projects])
  const hues = useMemo(() => projectHues(allProjects), [allProjects])
  const listProjects = useMemo(() => oneList ? spaceProjects({ projects, space: { id: space?.id ?? null }, nav: { projectOrder } } as SidebarInput) : undefined, [oneList, projects, space, projectOrder])
  // The shelves stand at the foot of the panel while the list leaves room.
  const renderer = useGpuixRequired()
  const [boxHeight, setBoxHeight] = useState(0)
  useEffect(() => boxNode && oneList ? observeElementBounds(renderer, boxNode.id, ({ rect }) => { if (rect) setBoxHeight(rect.height) }) : undefined, [renderer, boxNode, oneList])
  const shelfAt = rows.findIndex((row) => row.kind === 'shelf')
  const room = shelfAt < 0 ? 0 : Math.max(12, Math.floor(boxHeight - 12 - rows.reduce((sum, row) => sum + (rowHeight(row) ?? 60), 0)))
  const ctx = { list: { byId, hues, pulls, children, projects: listProjects }, selectedId: !onHome ? null : oneList ? openRow(selectedId, children) : selectedId, activity, unread, composerDrafts, toggleChildren, toggleMore, toggleOlder, loadOlder }
  // `sidebar-surface-enter`: the actions and the list rise 4px into place when the panel appears (not at launch, not from the keyboard).
  const [enter] = useState(surfaceEnters)

  return (
    <div style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%' }}>
      <Rise kind="surface" play={enter} style={{ flexGrow: 1, minHeight: 0 }}>
      <SidebarNav draftActive={freeDraftSelected} hasDraft={!!composerDrafts['free:main']} />
      {/* Rows dissolve at both ends instead of being cut by a line: the first and last 10px are padding at rest. */}
      <div testId="sidebar-viewport" ref={setBoxNode} edgeFade={EDGE_FADE ? { top: 10, bottom: 16 } : undefined} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 }}>
      <SidebarWindow list={listNode} box={boxNode} setList={setListNode} onVisible={onVisibleRows} entries={[
        ...withGroups(rows, groups).flatMap((item): SidebarWindowEntry[] => { const entry: SidebarWindowEntry = item.kind === 'group' ? {
          key: `group:${item.group.id}`, height: item.group.height, pinned: true,
          render: () => <DisclosureGroup mode={item.group.mode} height={item.group.height} onDone={() => finish(item.group.id)}>
            {/* The block drifts and fades; inside it each row's connectors draw and the rows fade in turn (`../tree`). */}
            {item.rows.map((row, i) => (
              <TreeMotion.Provider key={row.key} value={groupMotion(item.group, i, item.rows.length)}>
                <TreeRise>{blockRow(row, ctx)}</TreeRise>
              </TreeMotion.Provider>
            ))}
          </DisclosureGroup>,
        } : {
          key: item.row.key, height: rowHeight(item.row),
          // Completion owns a hold/leave lifecycle even outside the mount window.
          pinned: item.row.kind === 'child' && ctx.selectedId !== item.row.thread.id && rowPhase(item.row.thread) !== 'working',
          render: (firstMount) => risen.has(item.row.key)
            ? <Rise kind="row" play={firstMount}><TreeMotion.Provider value={firstMount ? ARRIVE : null}>{blockRow(item.row, ctx)}</TreeMotion.Provider></Rise>
            : blockRow(item.row, ctx),
        }
          return item.kind === 'row' && shelfAt >= 0 && item.row === rows[shelfAt] ? [{ key: '__room', height: room, render: () => <div style={{ height: room }} /> }, entry] : [entry]
        }),
        { key: '__end', height: 12, render: () => <div style={{ height: 12 }} /> },
      ]} />
      </div>
      </Rise>
    </div>
  )
}

/** A child that just started: its connectors draw once the old last child's elbow has turned into a tee. */
const ARRIVE: TreeMotionState = { mode: 'enter', index: 0, count: 1, lead: ARRIVAL_LEAD, rise: 0 }
const groupMotions = new WeakMap<Group, TreeMotionState[]>()
/** One stable motion per row of an animating disclosure group (the rows fade only; the block already drifts). */
function groupMotion(group: Group, index: number, count: number): TreeMotionState {
  let list = groupMotions.get(group)
  if (!list) groupMotions.set(group, (list = []))
  return (list[index] ??= { mode: group.mode === 'open' ? 'enter' : 'leave', index, count, rise: 0 })
}

/** Project rows slide as a block while a project is dragged (`sidebar/reorder.tsx`). */
function blockRow(row: Row, ctx: Parameters<typeof renderRow>[1]) {
  return inProjectBlock(row) ? <BlockRow key={row.key} id={row.key}>{renderRow(row, ctx)}</BlockRow> : renderRow(row, ctx)
}

function renderRow(
  row: Row,
  ctx: {
    /** What the one list's rows say that the others leave to their folder. */
    list: { byId: Map<string, Project>; hues: ReturnType<typeof projectHues>; pulls: ReturnType<typeof useListPulls>; children: Record<string, Thread>; projects?: readonly Project[] }
    selectedId: string | null
    activity: ReturnType<typeof getNav>['activity']
    unread: ReturnType<typeof getNav>['unread']
    composerDrafts: ReturnType<typeof getNav>['composerDrafts']
    toggleChildren: (id: string, open: boolean) => void
    toggleMore: (id: string) => void
    toggleOlder: (id: string) => void
    loadOlder: (id: string) => void
  },
) {
  switch (row.kind) {
    case 'label':
      return <SectionLabel key={row.key} text={row.text} projects={ctx.list.projects} />
    case 'message':
      return <MessageRow key={row.key} text={row.text} clearFilter={row.clearFilter} />
    case 'project':
      return (
        <ProjectHeader
          key={row.key}
          project={row.project}
          first={row.first}
          open={row.open}
          active={row.active}
          status={row.status}
          activity={row.activity}
          hasDraft={row.hasDraft}
          canMoveUp={row.canMoveUp}
          canMoveDown={row.canMoveDown}
        />
      )
    case 'create-coordinator':
      return <CreateCoordinatorRow key={row.key} project={row.project} />
    case 'gone-copy':
      return <GoneCopyRow key={row.key} project={row.project} copy={row.copy} />
    case 'shelf':
      return <ShelfRow key={row.key} id={row.key} title={row.title} count={row.count} open={row.open} onToggle={ctx.toggleOlder} />
    case 'thread':
      if (row.card) return (
        <ListRow
          key={row.key}
          thread={row.thread}
          slim={row.card === 'slim'}
          placed={row.placed}
          project={ctx.list.byId.get(row.thread.project_id)}
          hue={ctx.list.hues.get(row.thread.project_id)}
          pull={ctx.list.pulls.get(row.thread.id)}
          agents={agentsAtWork(row.thread.id, ctx.list.children)}
          selected={ctx.selectedId === row.thread.id}
          activity={ctx.activity[row.thread.id]}
          unread={!!ctx.unread[row.thread.id]}
          hasDraft={!!ctx.composerDrafts[`thread:${row.thread.id}`]}
        />
      )
      return (
        <ThreadRow
          key={row.key}
          thread={row.thread}
          depth={row.depth}
          childCount={row.childCount}
          childrenOpen={row.childrenOpen}
          nested={row.nested}
          placed={row.placed}
          last={row.last}
          rails={row.rails}
          selected={ctx.selectedId === row.thread.id}
          activity={ctx.activity[row.thread.id]}
          unread={!!ctx.unread[row.thread.id]}
          hasDraft={!!ctx.composerDrafts[`thread:${row.thread.id}`]}
          onToggleChildren={ctx.toggleChildren}
        />
      )
    case 'child':
      return (
        <ChildRow
          key={row.key}
          thread={row.thread}
          depth={row.depth}
          childCount={row.childCount}
          childrenOpen={row.childrenOpen}
          placed={row.placed}
          last={row.last}
          rails={row.rails}
          selected={ctx.selectedId === row.thread.id}
          onToggleChildren={ctx.toggleChildren}
        />
      )
    case 'more':
      return <MoreRow key={row.key} projectId={row.projectId} count={row.count} showAll={row.showAll} older={row.older} onToggle={row.older ? ctx.loadOlder : ctx.toggleMore} />
    case 'older':
      return <OlderRow key={row.key} projectId={row.projectId} open={row.open} onToggle={ctx.toggleOlder} />
    case 'archived':
      return <ArchivedRow key={row.key} projectId={row.projectId} />
    case 'no-threads':
      return <NoThreadsRow key={row.key} />
    case 'empty-space':
      return <EmptySpaceRow key={row.key} onlySpace={row.onlySpace} />
    case 'recents':
      return <RecentsHeader key={row.key} open={row.open} />
  }
}
