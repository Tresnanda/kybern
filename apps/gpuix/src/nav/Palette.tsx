import { setOneList, useOneList } from '../sidebar/oneList.ts'
import { setAppearance } from '../settings/appearance.ts'
import { StatusGlyph } from '../tasks/Glyphs.tsx'
import { quickAdd, openTask, useTasks } from '../tasks/store.ts'
import { toggleDock } from '../dock/store.ts'
import { splitFocusedPane, useSplitRoot } from '../split/store.ts'
import { closeFocusedPane } from '../tabs/open.ts'
import { STATUS_LABEL } from '@/state/tasksModel'
// Search palette (⌘K, the sidebar's search button): `views/Palette.tsx`. One
// input over grouped results: suggested commands, the 40 most recent threads,
// projects. Typing filters by label and keywords; ↑/↓ move the highlight, Enter
// runs it, Escape closes. Opened from the search button it fades in like the
// desktop's command dialog; opened with ⌘K it appears at once. It closes at once.
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { relativeTime } from '@/lib/format'
import { isFreeChatProject, type Thread } from '../../../../packages/kybern-client/src/types.ts'
import { isChildThread } from '../../../../packages/kybern-client/src/subagents.ts'
import { NotesOverlays } from '../notes/Overlays.tsx'
import { newNote, openNote, openQuickNote, useNotes } from '../notes/store.ts'
import { MenuGroup, MenuIcon, MenuLead, MenuLine, MenuLit, menuRow, MenuText } from '../kit/menuRow.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { MatrixLoader } from '../MatrixLoader.tsx'
import { getClient, getState, useApp } from '../state.ts'
import { renameProjectInline } from '../sidebar/renameProject.ts'
import { GROUP_COPY, isGroupProject } from '../../../../packages/kybern-client/src/groups.ts'
import { addGroup, addRepository } from '../groups/add.ts'
import { useGroupsSupported } from '../groups/store.ts'
import { showDialog } from '../dialogs/store.ts'
import { PROJECT_RENAME_COPY } from '../../../../packages/kybern-client/src/projectName.ts'
import { SPACE_COPY, inSpace } from '../../../../packages/kybern-client/src/spaces.ts'
import { switchSpace, useCurrentSpaceId } from '../spaces/current.ts'
import { openSpaceEditor } from '../spaces/ui.ts'
import { useSpaces } from '../spaces/store.ts'
import { useSandboxesPage } from '../sandboxes/store.ts'
import { SpaceLogo } from '../spaces/SpaceLogo.tsx'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import { N } from './glyphs.ts'
import { doneStep, toggleDone } from './done.ts'
import { canMoveNavHistory, goBack, goForward, goPage, isNavEntryValid, newThread, openThread } from './history.ts'
import { Dialog, muted } from './overlay.tsx'
import { Kbd } from '../kit/Kbd.tsx'
import { isEmacsCtrl, SHORTCUT, shortcutCaps } from '../platform/keys.ts'
import { hasMachine } from '../machines/index.ts'
import { withoutMovedCopies } from '../machines/merged.ts'
import { getNav, setNav, useNav } from './store.ts'
import { ProjectIcon } from '../projects/ProjectIcon.tsx'

interface Item {
  id: string
  label: string
  keywords: string
  group: 'Suggested' | 'Threads' | 'Notes' | 'Tasks' | 'Projects' | 'Themes'
  icon: ReactNode
  meta?: ReactNode
  run: () => void
}

export function Palette() {
  const open = useNav((s) => s.paletteOpen)
  return <><NotesOverlays />{open && <PaletteDialog />}</>
}

function PaletteDialog() {
  const t = useTheme()
  const { renderer } = useGpuix()
  const notes = useNotes((s) => s.notes)
  const listed = useApp((s) => withoutMovedCopies(s.threads, hasMachine))
  // Agents other machines run for a thread here are not in the list but can be found and opened by title.
  const childrenNav = useNav((s) => s.children)
  const threads = useMemo(() => {
    const remote = Object.values(childrenNav).filter((child): child is typeof child & { machineId: string } => !!(child as { machineId?: string }).machineId)
    return remote.length ? [...listed, ...remote] : listed
  }, [listed, childrenNav])
  const projects = useApp((s) => s.projects)
  const history = useNav((s) => s.history)
  const settingsOpen = useNav((s) => s.settingsOpen)
  const page = useNav((s) => s.page)
  const taskMap = useTasks((s) => s.tasks)
  const spaceId = useCurrentSpaceId()
  const spaces = useSpaces((s) => s.spaces)
  const spacesOn = useSpaces((s) => s.supported === true)
  const current = spaces.find((space) => space.id === spaceId) ?? null
  // The project of the open thread, or of the draft on the home screen.
  const renamable = useApp((s) => {
    const id = s.selectedId ? s.threads.find((x) => x.id === s.selectedId)?.project_id : s.draft.projectId
    return id && !isFreeChatProject(id) ? (s.projects.find((p) => p.id === id) ?? null) : null
  })
  const selectedId = useApp((s) => s.selectedId)
  const step = page === 'home' && !settingsOpen ? doneStep(listed.find((thread) => thread.id === selectedId)) : null
  const inSplit = useSplitRoot().kind === 'split'
  const groupsOn = useGroupsSupported()
  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState(0)
  // Archived threads are found by the daemon (titles and messages) once there is something to search for.
  const [archived, setArchived] = useState<{ query: string; threads: Thread[] }>({ query: '', threads: [] })
  useEffect(() => {
    const q = query.trim()
    const client = getClient()
    if (!q || !client) return
    let live = true
    const timer = setTimeout(() => {
      client
        .call('threads.search', { all_projects: true, query: q, include_archived: true, limit: 12 })
        .then((result) => {
          if (live) setArchived({ query: q, threads: result.threads.map((hit) => hit.thread).filter((th) => th.status === 'archived' && !isChildThread(th)) })
        })
        .catch(() => {})
    }, 180)
    return () => { live = false; clearTimeout(timer) }
  }, [query])
  const rowRefs = useRef(new Map<number, PublicInstance>())
  const close = () => setNav({ paletteOpen: false })

  const sandboxesOn = useSandboxesPage()
  const oneList = useOneList()
  const groups = useMemo(() => {
    const kbd = (keys: string[]) => <Kbd keys={keys} />
    const projectName = (id: string) => (isFreeChatProject(id) ? 'Free chat' : (projects.find((p) => p.id === id)?.name ?? ''))
    // Every other space, then "New space…" (§7.11): ⌃1–⌃8 and ⌃9 for the last (Alt off macOS), as on the rail.
    const spaceCommands = (): Item[] => [
      ...spaces.flatMap((space, index): Item[] => space.id === spaceId ? [] : [{
        id: `space:${space.id}`,
        label: SPACE_COPY.switchTo(space.name),
        keywords: `switch space ${space.name}`,
        group: 'Suggested',
        icon: <SpaceLogo space={space} size={16} />,
        meta: spaces.length >= 2 && (index < 8 || (index === spaces.length - 1 && spaces.length > 8)) ? kbd([SHORTCUT.space, index === spaces.length - 1 && spaces.length > 8 ? '9' : String(index + 1)]) : undefined,
        run: () => { switchSpace(space.id, 'pointer') },
      }]),
      ...(current ? [{ id: 'space-rename', label: SPACE_COPY.paletteRename, keywords: 'rename edit space name color icon', group: 'Suggested' as const, icon: <MenuIcon source={N.pencil} />, run: () => openSpaceEditor({ anchor: current.id, mode: 'edit', still: true }) }] : []),
      { id: 'space-new', label: SPACE_COPY.paletteNew, keywords: 'new space create group projects', group: 'Suggested', icon: <MenuIcon source={N.plus} />, run: () => openSpaceEditor({ anchor: 'plus', mode: 'create', still: true }) },
    ]
    const actions: Item[] = [
      {
        id: 'resume',
        label: 'Resume session',
        keywords: 'resume sessions import saved external conversation',
        group: 'Suggested',
        icon: <MenuIcon source={N.clock} />,
        run: () => {
          const s = getState()
          const thread = s.selectedId ? s.threads.find((x) => x.id === s.selectedId) : undefined
          setNav({ sessions: { projectId: s.selectedId ? (thread?.project_id ?? null) : (s.draft.projectId ?? null) } })
        },
      },
      {
        id: 'new',
        label: 'New thread',
        keywords: 'new thread create',
        group: 'Suggested',
        icon: <MenuIcon source={N.newThread} />,
        meta: page === 'notes' ? undefined : kbd(['⌘', 'N']),
        run: () => newThread(),
      },
      // Notes and Tasks have no dock.
      ...(page === 'notes' || page === 'tasks'
        ? []
        : [{ id: 'dock', label: 'Toggle right sidebar', keywords: 'panel dock changes terminal', group: 'Suggested' as const, icon: <MenuIcon source={N.panelRight} />, meta: kbd(['⌘', 'J']), run: () => toggleDock() }]),
      ...(selectedId && page === 'home'
        ? [{ id: 'split', label: 'Split right', keywords: 'split pane thread column', group: 'Suggested' as const, icon: <MenuIcon source={N.splitRight} />, meta: kbd(['⌘', '\\']), run: () => void splitFocusedPane('horizontal') }]
        : []),
      ...(step === 'ready' || step === 'done'
        ? [{ id: 'done', label: step === 'done' ? 'Move thread back from Done' : 'Mark thread as done', keywords: 'done finish complete settle clear put away move back', group: 'Suggested' as const, icon: <MenuIcon source={step === 'done' ? N.undo : N.circleCheck} />, meta: kbd(['⌘', '⇧', 'D']), run: () => void toggleDone() }]
        : []),
      // Runs after the palette closes, so the pane closes while the tabs are on screen.
      ...(inSplit && page === 'home' && !settingsOpen
        ? [{ id: 'close-pane', label: 'Close pane', keywords: 'close pane split group column', group: 'Suggested' as const, icon: <MenuIcon source={N.x} />, meta: kbd(['⌘', '⇧', 'W']), run: () => void closeFocusedPane() }]
        : []),
      ...(settingsOpen || canMoveNavHistory(history, -1, isNavEntryValid)
        ? [{ id: 'go-back', label: 'Go back', keywords: 'back previous history navigate return', group: 'Suggested' as const, icon: <MenuIcon source={N.arrowLeft} />, meta: kbd(shortcutCaps(SHORTCUT.back)), run: () => void goBack() }]
        : []),
      ...(!settingsOpen && canMoveNavHistory(history, 1, isNavEntryValid)
        ? [{ id: 'go-forward', label: 'Go forward', keywords: 'forward next history navigate', group: 'Suggested' as const, icon: <MenuIcon source={N.arrowRight} />, meta: kbd(shortcutCaps(SHORTCUT.forward)), run: () => void goForward() }]
        : []),
      ...(spacesOn ? spaceCommands() : []),
      ...(renamable
        ? [{ id: 'project-rename', label: PROJECT_RENAME_COPY.palette, keywords: `rename project name ${renamable.name}`, group: 'Suggested' as const, icon: <MenuIcon source={N.pencil} />, run: () => renameProjectInline(renamable.id) }]
        : []),
      // Sheet 1: the keyboard path to both kinds of project is one step.
      { id: 'project-add', label: GROUP_COPY.paletteAddProject, keywords: 'add project folder repository open', group: 'Suggested', icon: <MenuIcon source={N.folder} />, run: () => void addRepository(renderer) },
      ...(groupsOn
        ? [{ id: 'project-add-group', label: GROUP_COPY.paletteAddGroup, keywords: 'add group repositories multi repo monorepo folder', group: 'Suggested' as const, icon: <MenuIcon source={N.folders} />, run: () => void addGroup(renderer) }]
        : []),
      ...(renamable && isGroupProject(renamable)
        ? [{ id: 'project-repositories', label: GROUP_COPY.paletteEditRepositories, keywords: `repositories members group ${renamable.name}`, group: 'Suggested' as const, icon: <MenuIcon source={N.repo} />, run: () => showDialog({ kind: 'repositories', projectId: renamable.id }) }]
        : []),
      {
        id: 'settings',
        label: 'Settings',
        keywords: 'settings preferences',
        group: 'Suggested',
        icon: <MenuIcon source={N.settings} />,
        meta: kbd(['⌘', ',']),
        run: () => setNav({ settingsOpen: true }),
      },
    ]
    const threadItems: Item[] = [...threads]
      .filter((thread) => inSpace(thread.project_id, projects, spaceId))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .slice(0, 40)
      .map((thread) => ({
        id: `thread:${thread.id}`,
        label: thread.title || 'Untitled',
        keywords: `${thread.title} ${projectName(thread.project_id)}`,
        group: 'Threads',
        icon: thread.status === 'running' ? <MatrixLoader /> : <ProviderMark kind={thread.provider.kind} size={14} />,
        meta: (
          <>
            <div style={{ display: 'flex', width: 96, justifyContent: 'flex-end', flexShrink: 0 }}>
              <Label color={muted(t, 0.79)} size={12} truncate>
                {projectName(thread.project_id)}
              </Label>
            </div>
            <div style={{ display: 'flex', width: 40, justifyContent: 'flex-end', flexShrink: 0 }}>
              <Label color={muted(t, 0.79)} size={10}>
                {relativeTime(thread.updated_at)}
              </Label>
            </div>
          </>
        ),
        run: () => openThread(thread.id, (thread as { machineId?: string }).machineId),
      }))
    const taskItems: Item[] = [
      { id: 'task-new', label: 'New task', keywords: 'new task create todo add', group: 'Tasks', icon: <MenuIcon source={N.plus} />, run: () => { goPage('tasks'); quickAdd() } },
      { id: 'task-open', label: 'Open Tasks', keywords: 'tasks open list board todo', group: 'Tasks', icon: <MenuIcon source={N.tasks} />, run: () => goPage('tasks') },
      ...Object.values(taskMap)
        .filter((task) => inSpace(task.project_id, projects, spaceId))
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
        .slice(0, 50)
        .map((task): Item => ({
          id: `task:${task.id}`,
          label: task.title || 'Untitled',
          keywords: `${task.key} ${task.key.replace('-', ' ')} ${STATUS_LABEL[task.status]}`,
          group: 'Tasks',
          icon: <StatusGlyph status={task.status} />,
          meta: <Label color={muted(t, 0.79)} size={10}>{task.key}</Label>,
          run: () => { goPage('tasks'); openTask(task.id) },
        })),
    ]
    // Found by name only: the list that opens is for what is used all day.
    const sandboxItems: Item[] = sandboxesOn && query.trim() ? [{ id: 'sandboxes-open', label: 'Open Sandboxes', keywords: 'sandboxes cloud boat instabox asleep', group: 'Suggested', icon: <MenuIcon source={N.sandboxes} />, run: () => goPage('sandboxes') }] : []
    const themeItems: Item[] = [
      {
        id: 'theme',
        label: 'Toggle theme',
        keywords: 'theme dark light appearance switch mode toggle',
        group: 'Themes',
        icon: <MenuIcon source={t.variant === 'dark' ? N.sun : N.moon} />,
        meta: <Label color={muted(t, 0.79)} size={10}>{t.variant === 'dark' ? 'Switch to light' : 'Switch to dark'}</Label>,
        run: () => setAppearance({ theme: t.variant === 'dark' ? 'light' : 'dark' }),
      },
    ]
    // Found by name only, like Sandboxes.
    const sidebarItems: Item[] = query.trim() ? [{ id: 'one-list', label: oneList ? 'Group threads by project' : 'Show threads in one list', keywords: 'sidebar boring flat inbox toggle', group: 'Themes', icon: <MenuIcon source={N.layoutSidebar} />, run: () => setOneList(!oneList) }] : []
    const projectItems: Item[] = projects
      .filter((p) => !isFreeChatProject(p.id) && inSpace(p.id, projects, spaceId))
      .map((p) => ({
        id: `project:${p.id}`,
        label: p.name,
        keywords: `${p.name} ${p.path}`,
        group: 'Projects',
        icon: <ProjectIcon menu open projectId={p.id} group={isGroupProject(p)} />,
        meta: (
          <div style={{ display: 'flex', minWidth: 0, flexShrink: 1, justifyContent: 'flex-end' }}>
            <Label color={muted(t, 0.79)} size={12} truncate>
              {p.path}
            </Label>
          </div>
        ),
        run: () => newThread(p.id),
      }))
    const noteItems: Item[] = [
      { id: 'note-new', label: 'New note', keywords: 'new note create write notes', group: 'Notes', icon: <MenuIcon source={N.plus} />, meta: page === 'notes' ? kbd(['⌘', 'N']) : undefined, run: () => void newNote() },
      { id: 'note-capture', label: 'Capture note…', keywords: 'quick note capture jot write notes', group: 'Notes', icon: <MenuIcon source={N.pencil} />, meta: kbd(['⌘', '⇧', 'N']), run: openQuickNote },
      { id: 'note-open', label: 'Open Notes', keywords: 'notes open list pages', group: 'Notes', icon: <MenuIcon source={N.note} />, run: () => goPage('notes') },
      ...notes.filter((n) => !n.deleted_at && inSpace(n.project_id, projects, spaceId)).sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 50).map((note): Item => ({ id: `note:${note.id}`, label: note.title || 'Untitled', keywords: `${note.title} ${note.preview}`, group: 'Notes', icon: <MenuIcon source={N.note} />, run: () => openNote(note.id) })),
    ]
    const all = [...actions, ...threadItems, ...noteItems, ...taskItems, ...sandboxItems, ...projectItems, ...themeItems, ...sidebarItems]
    const q = query.trim().toLowerCase()
    // The daemon matched these on their title or messages, so they skip the label filter; they follow the listed threads.
    const archivedItems: Item[] = archived.query.toLowerCase() === q
      ? archived.threads.filter((thread) => inSpace(thread.project_id, projects, spaceId)).map((thread) => ({
        id: `thread:${thread.id}`,
        label: thread.title || 'Untitled',
        keywords: '',
        group: 'Threads',
        icon: <MenuIcon source={N.archive} />,
        meta: (
          <>
            <div style={{ display: 'flex', width: 96, justifyContent: 'flex-end', flexShrink: 0 }}>
              <Label color={muted(t, 0.79)} size={12} truncate>
                {projectName(thread.project_id)}
              </Label>
            </div>
            <div style={{ display: 'flex', width: 40, justifyContent: 'flex-end', flexShrink: 0 }}>
              <Label color={muted(t, 0.79)} size={10}>
                {relativeTime(thread.updated_at)}
              </Label>
            </div>
          </>
        ),
        run: () => openThread(thread.id),
      }))
      : []
    const matched = q ? [...all.filter((item) => `${item.label} ${item.keywords}`.toLowerCase().includes(q)), ...archivedItems] : all
    const order: Item['group'][] = ['Suggested', 'Threads', 'Notes', 'Tasks', 'Projects', 'Themes']
    return order.map((group) => ({ group, items: matched.filter((item) => item.group === group) })).filter((g) => g.items.length > 0)
  }, [archived, notes, threads, projects, taskMap, spaceId, spaces, spacesOn, selectedId, inSplit, history, settingsOpen, page, query, t, renamable, groupsOn, renderer, sandboxesOn, oneList, step])

  const flat = groups.flatMap((g) => g.items)
  const active = Math.min(highlight, Math.max(0, flat.length - 1))
  const run = (item: Item | undefined) => {
    if (!item) return
    close()
    if (item.id !== 'settings' && item.id !== 'go-back' && item.id !== 'go-forward') setNav({ settingsOpen: false })
    item.run()
  }
  // Keys can arrive faster than renders: step from the latest highlight, not this render's.
  const latest = useRef(active)
  latest.current = active
  const move = (step: 1 | -1) => {
    if (!flat.length) return
    const next = (latest.current + step + flat.length) % flat.length
    latest.current = next
    setHighlight(next)
    const el = rowRefs.current.get(next)
    if (el) renderer?.scrollIntoView?.(el.id)
  }

  let index = -1
  return (
    // The desktop's CommandDialogPopup has no backdrop filter; here the card frosts like a menu on whole-window glass (the dialog path).
    <Dialog onClose={close} width={672} variant="palette" testId="palette" instant={getNav().keyboardNav}>
      <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0, paddingLeft: 0, paddingRight: 0 }}>
        <div style={{ paddingLeft: 10, paddingRight: 10, paddingTop: 6, paddingBottom: 6 }}>
          <SearchField
            bare
            autoFocus
            label="Search the palette"
            size="lg"
            value={query}
            testId="palette-input"
            placeholder="Search threads, notes, tasks, projects, and commands"
            shell={{ height: 36, paddingLeft: 10, paddingRight: 10 }}
            style={{ fontSize: 15 }}
            onChange={(value) => {
              setQuery(value)
              setHighlight(0)
            }}
            onSubmit={() => run(flat[active])}
            onKeyDown={(e) => {
              const key = e.key ?? ''
              if (key === 'escape') close()
              else if (key === 'down' || (key === 'n' && isEmacsCtrl(e.modifiers))) move(1)
              else if (key === 'up' || (key === 'p' && isEmacsCtrl(e.modifiers))) move(-1)
            }}
          />
        </div>
        {flat.length === 0 ? (
          <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 40, paddingBottom: 40 }}>
            <Label color={muted(t, 0.79)}>No matches. Try a thread title or a project name.</Label>
          </div>
        ) : (
          <div testId="palette-list" style={{ display: 'flex', flexDirection: 'column', maxHeight: 384, overflowY: 'scroll', paddingLeft: 6, paddingRight: 6, paddingBottom: 6 }}>
            {groups.map((group, groupIndex) => (
              <div key={group.group} style={{ display: 'flex', flexDirection: 'column' }}>
                {groupIndex > 0 && <MenuLine />}
                <MenuGroup>{group.group}</MenuGroup>
                {group.items.map((item) => {
                  index += 1
                  const at = index
                  return (
                    <div
                      key={item.id}
                      ref={(el) => {
                        if (el) rowRefs.current.set(at, el)
                        else rowRefs.current.delete(at)
                      }}
                      testId={`palette-item-${item.id}`}
                      onMouseMove={() => {
                        if (active !== at) setHighlight(at)
                      }}
                      onClick={() => run(item)}
                      style={{ ...menuRow(t, { active: at === active }), minHeight: 34 }}
                    >
                      <MenuLit value={at === active}>
                        <MenuLead>{item.icon}</MenuLead>
                        <MenuText>{item.label}</MenuText>
                      </MenuLit>
                      {item.meta}
                    </div>
                  )
                })}
              </div>
            ))}
          </div>
        )}
      </div>
    </Dialog>
  )
}

