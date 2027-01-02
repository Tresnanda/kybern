import { agentKind } from '../../../../packages/kybern-client/src/grokBuild.ts'
import { useSidebarRowLease } from './Window.tsx'
import { toastProblem } from '../problems/toast.ts'
import { startProjectRename, stopProjectRename, useRenamingProject } from './renameProject.ts'
import { PROJECT_RENAME_COPY, renamedProject } from '../../../../packages/kybern-client/src/projectName.ts'
import { Button } from '../kit/Button.tsx'
import { CONTROL } from '../kit/controls.ts'
import { MENU, MenuTrail } from '../kit/menuRow.tsx'
import { IconButton, type IconButtonProps } from '../kit/IconButton.tsx'
import { MachineFilter } from './MachineFilter.tsx'
import { MoveToSpaceMenu } from '../spaces/MoveToSpace.tsx'
import { inCurrentSpace } from '../spaces/current.ts'
import { SPACE_COPY } from '../../../../packages/kybern-client/src/spaces.ts'
import { canOpenInSplit, collectThreadPanes, openThreadInSplit, useFocusedPane, useSplitRoot } from '../split/store.ts'
import { beginThreadDrag, trackThreadDrag, consumeThreadDrag, finishSplitDrag } from '../split/Workspace.tsx'
import { showDialog } from '../dialogs/store.ts'
import { addGroup, addRepository } from '../groups/add.ts'
import { useGroupsSupported } from '../groups/store.ts'
import { GROUP_COPY, groupRowLabel, isGroupProject } from '../../../../packages/kybern-client/src/groups.ts'
import { RepoBadge } from '../groups/RepoBadge.tsx'
import { ProblemRow } from '../kit/Problem.tsx'
import { MachineSetupSheet } from '../provision/MachineSetupSheet.tsx'
import { goneCopyCopy } from './goneCopy.ts'
import type { GoneCopy } from '../machines/merged.ts'
// Thread panel rows (`views/Sidebar.tsx`, `views/subagents/SubagentSidebarRow.tsx`,
// `lib/kit/sidebarRowStyles.ts`). Rows are 28px with an 8px radius, 14px text,
// `--sidebar-accent` on hover and `--sidebar-accent-active` when selected.
// Hovering a row swaps its resting glyph for its actions: they fade and slide in
// like `.t-reveal` (sidebar/motion.tsx), and the glyph fades back afterwards.
//
// Each row is memoized and owns its hover state, so moving the pointer re-renders
// one row and a list update re-renders only the rows whose props changed.
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { childState, canStopDelegation } from '../../../../packages/kybern-client/src/delegations.ts'
import { SUBAGENT_SIDEBAR_HOLD_MS, subagentThreadPhase, type SubagentPhase } from '../../../../packages/kybern-client/src/subagents.ts'
import { FREE_CHAT_PROJECT_ID, type Project, type Thread, type ThreadActivityState } from '../../../../packages/kybern-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { MatrixLoader } from '../MatrixLoader.tsx'
import { doneStep, markDone, moveBack } from '../nav/done.ts'
import { archiveThread, removeProject, removeProjectCopy, renameProject, updateThread } from '../nav/actions.ts'
import { N } from '../nav/glyphs.ts'
import { newThread, openThread } from '../nav/history.ts'
import { ContextMenu, Menu, MenuItem, MenuSeparator, MenuSub, muted, Tip } from '../nav/overlay.tsx'
import { DEFAULT_FILTER, getNav, setNav, useNav } from '../nav/store.ts'
import { parentMachineOf } from '../nav/remoteChildren.ts'
import { callThread, getState, prefetchThread, toggleProject as toggleProjectState, type StateThread } from '../state.ts'
import { PREFETCH_HOVER_MS } from '../../../../packages/kybern-client/src/threadWarmth.ts'
import { machineHub } from '../machines/index.ts'
import { PlaceText } from '../machines/ThreadMachine.tsx'
import { SandboxMenuItems } from '../sandboxes/ThreadItems.tsx'
import { forkTargetsOf } from '../fork/targets.ts'
import { canProvision } from '../provision/targets.ts'
import { PROVISION_COPY } from '../../../../packages/kybern-client/src/provision.ts'
import { Label, ProviderMark, restIcon, useTheme, tone } from '../ui.tsx'
import { raisedFill, useGlass } from '../platform/glass.ts'
import type { Theme } from '../theme.ts'
import { beginProjectDrag, consumeProjectDrag, endProjectPending, trackProjectDrag } from './reorder.tsx'
import { leftSource } from '../drag/leave.ts'
import { filterSummary, isFiltering, providerLabel, threadAgents } from './model.ts'
import { pendingBadge } from '../../../../packages/kybern-client/src/threadAttention.ts'
import { popAnimation, popTransform, usePopOnChange } from '../kit/Pop.tsx'
import { Chevron } from '../motion/Chevron.tsx'
import { SwapOnChange } from '../motion/kit.tsx'
import { pressRow } from '../shell/motion.ts'
import { TreeLines } from '../tree/Tree.tsx'
import { rowTree } from './rowTree.ts'
import { accent, accentActive, INSET, markX, PLACED, PLACED_GAP, PLACED_ROW, STEP, THREAD_LABEL, THREAD_X, resting, restingIcon, ROW, quiet } from './rowStyle.ts'
import { relativeTime } from '@/lib/format'
import { useMinute } from './minute.ts'
import { FadeBack, Leave, markDisclosure, MarqueeLabel, PadTween, Reveal, TitleSwap } from './motion.tsx'
import { LogoMenuItem } from '../projects/LogoMenuItem.tsx'
import { ProjectIcon } from '../projects/ProjectIcon.tsx'

/** `DisclosureChevron`: a chevron that turns down with its content (220 ms, `motion/Chevron.tsx`). Rows re-export it for their callers. */
export { Chevron }

/** Open or close a project (or Recents); the rows it adds or removes animate as a block. */
function toggleProject(id: string) {
  markDisclosure()
  toggleProjectState(id)
}

/** Whether a row has been hovered since it mounted: its glyph fades back only after a hover. */
function useWasRevealed(reveal: boolean) {
  const [was, setWas] = useState(false)
  if (reveal && !was) setWas(true)
  return was
}

/** `pr-[4.75rem]`: room for the revealed actions. */
const ACTIONS_PAD = 76
/** The project row's trailing room for the New thread button, which never leaves: 4px clear of what stands before it. */
const PROJECT_PAD = 24
/** Room for a state's glyph (15px, 8px from the edge), as far from the title as the harness logo is. */
const GLYPH_PAD = 31
/** Room for an age ("59m", "Dec 12" is cut by the title's ellipsis first). */
const AGE_PAD = 40
/**
 * Where a row's trailing `sm` buttons sit: centred on the row's height (never a fixed `top`, which drifts when the
 * kit's control height changes), with the 15px glyph 8.5px from the edge, the row's own padding. The project row's
 * activity glyph then ends 6px before the New thread glyph (`PROJECT_PAD - 2` from the row padding).
 */
const TRAILING = { position: 'absolute', top: 0, bottom: 0, right: 4, display: 'flex', alignItems: 'center' } as const

/** amber-500 / dark:amber-300/90 (`StatusGlyph` pending dot). */
const amberDot = (t: Theme) => (t.variant === 'dark' ? 'rgba(255, 210, 48, 0.9)' : '#fe9a00')
/** amber-600 / dark:amber-300/90 (the "Pending" word). */
const amberText = (t: Theme) => (t.variant === 'dark' ? 'rgba(255, 210, 48, 0.9)' : '#e17100')

/** One native ancestor owns the entire row, including its revealed controls.
 * Child enter/leave counters become unbalanced when controls unmount on reflow.
 */
function useHover() {
  const [hover, setHover] = useState(false)
  return { hover, bind: {
    onMouseEnter: () => setHover(true),
    onMouseLeave: () => setHover(false),
  } }
}

/** Right-click opens a context menu at the pointer. */
function useContextMenu() {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null)
  useSidebarRowLease(at !== null)
  return {
    at,
    close: () => setAt(null),
    onAuxClick: (e: { isRightClick?: boolean; button?: number; x?: number; y?: number }) => {
      if (e.isRightClick || e.button === 2) setAt({ x: e.x ?? 0, y: e.y ?? 0 })
    },
  }
}

/** The kit `IconButton` with the sidebar's tooltip (`tooltip` is the text, then any shortcut keys). */
export function SidebarIconButton({ tooltip, tooltipSide = 'top', ...props }: IconButtonProps & { tooltip?: string | string[]; tooltipSide?: 'top' | 'bottom' | 'right' }) {
  const button = <IconButton {...props} />
  if (!tooltip) return button
  const [text, ...keys] = Array.isArray(tooltip) ? tooltip : [tooltip]
  return (
    <Tip label={text!} shortcut={keys.length ? keys : undefined} side={tooltipSide} size={CONTROL[props.size ?? 'md'].height}>
      {button}
    </Tip>
  )
}

/**
 * The old numeric-size sidebar button, kept as a thin wrapper over `SidebarIconButton` for `dock/Dock.tsx`'s tab strip (the tab-strip
 * lane replaces it). New code uses `kit/IconButton` or `SidebarIconButton`.
 */
function LegacyIconButton({ size = 20, glyph = 14, tooltip, tooltipSide, ...rest }: { icon: string; size?: number; glyph?: number; label: string; tooltip?: string | string[]; tooltipSide?: 'top' | 'bottom'; onClick?: () => void; active?: boolean; testId?: string; press?: boolean; radius?: number; color?: string; hoverColor?: string }) {
  return <SidebarIconButton icon={rest.icon} label={rest.label} onClick={rest.onClick} active={rest.active} testId={rest.testId} size={size >= 32 ? 'lg' : size >= 26 ? 'md' : 'sm'} glyph={glyph} tooltip={tooltip} tooltipSide={tooltipSide} />
}
export { LegacyIconButton as IconButton }

export function Dot({ color, pop = false }: { color: string; /** Pops in (`t-pop`) when it mounts. */ pop?: boolean }) {
  return <div paintTransform={pop ? popTransform() : undefined} style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color, flexShrink: 0 }} />
}

type GlyphState = 'pending' | 'working' | 'failed' | 'monitoring' | 'unread' | 'pinned' | 'none'

/**
 * `StatusGlyph`: pending, working, failed, monitoring, unread, in that order (then the pin of a pinned thread). A change cross-swaps
 * the way `IconSwap` does (the old glyph shrinks and blurs out while the new one grows in, 250 ms), and a failed or unread dot that
 * appears after the row first rendered also pops, like "Pending". The box keeps its size, so the swap never moves the row.
 */
export function StatusGlyph({ status, activity, unread, pinned = false }: { status: Thread['status'] | null; activity?: ThreadActivityState; unread?: boolean; pinned?: boolean }) {
  const t = useTheme()
  const state: GlyphState = status === 'awaiting-approval' ? 'pending' : status === 'running' || activity === 'working' ? 'working' : status === 'failed' ? 'failed' : activity === 'monitoring' ? 'monitoring' : unread ? 'unread' : pinned ? 'pinned' : 'none'
  const pop = usePopOnChange(state === 'failed' || state === 'unread')
  const glyph =
    state === 'pending' ? <Dot color={amberDot(t)} />
    : state === 'working' ? <MatrixLoader cycle={1600} />
    : state === 'failed' ? <Dot color={t.red} pop={pop} />
    : state === 'monitoring' ? <Icon source={N.clock} size={12} color={muted(t, 0.75)} />
    : state === 'unread' ? <Dot color={t.link} pop={pop} />
    : state === 'pinned' ? <Icon source={N.pinFilled} size={12} color={muted(t, 0.34)} />
    : null
  return (
    <SwapOnChange kind="icon" active={state} style={{ width: 15, height: 15 }}>
      {glyph}
    </SwapOnChange>
  )
}

/** `DraftMarker`: the 12px pencil for an unsent composer draft. */
function DraftMarker() {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', width: 16, height: 16, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
      <Icon source={N.pencil} size={12} color={muted(t, 0.65)} />
    </div>
  )
}

function useRowTree(input: Parameters<typeof rowTree>[0]) {
  const { depth, last, rails, open, toggle, anchor, flat } = input
  return useMemo(() => rowTree({ depth, last, rails, open, toggle, anchor, flat }), [depth, last, rails, open, toggle, anchor, flat])
}

/** A row's mark and text: the title's line, and where it runs under it. Both start in the mark's column. */
function Lines({ mark, place, children }: { mark: ReactNode; place: ReactNode; children: ReactNode }) {
  const line = { display: 'flex', alignItems: 'center', gap: 6, flexGrow: 1, minWidth: 0 } as const
  if (!place) return <>{mark}<div style={line}>{children}</div></>
  return (
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
      <div style={{ ...line, flexGrow: 0, height: 20, gap: ROW.gap }}>{mark}<div style={line}>{children}</div></div>
      <div style={{ ...line, flexGrow: 0, height: 16 }}>{place}</div>
    </div>
  )
}

/** Whose thread it is, in the glyph column; on a two-line row beside its title. */
function Mark({ kind, tall = false }: { kind: string; tall?: boolean }) {
  return (
    <div style={{ display: 'flex', width: 16, height: tall ? 20 : 16, alignItems: 'center', justifyContent: 'center', flexShrink: 0, pointerEvents: 'none' }}>
      <ProviderMark kind={kind} size={12} quiet />
    </div>
  )
}

/** The expand control for a row's nested children (`size-6`). */
function ChildToggle({ depth, open, onToggle, label, testId }: { depth: number; open: boolean; onToggle: () => void; label: string; testId?: string }) {
  const t = useTheme()
  const { hover, bind } = useHover()
  return (
    <div
      testId={testId}
      aria-label={label}
      role="button"
      {...bind}
      onClick={onToggle}
      // It leads the mark: a root row's under its project's folder, a nested row's on its parent's stem.
      style={{ position: 'absolute', left: 4 + depth * STEP, top: 3, width: 24, height: 24, display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: 6, cursor: 'pointer' }}
    >
      <Chevron open={open} color={restIcon(t, hover)} />
    </div>
  )
}

/** Add project: pick a folder with the system panel, then open its draft (`onAddProject`). */
export function useAddProject() {
  const { renderer } = useGpuix()
  return () => addRepository(renderer)
}

/**
 * The Projects "+" (L3 sheet 1): with group projects available it opens a two-row menu, Repository… (today's flow) and
 * Group of repositories…; on an older daemon it adds a repository directly, as before.
 */
function AddProjectButton() {
  const { renderer } = useGpuix()
  const groups = useGroupsSupported()
  const [open, setOpen] = useState(false)
  useSidebarRowLease(open)
  if (!groups) return <SidebarIconButton quiet icon={N.plus} size="sm" glyph={15} label="Add project" tooltip="Add project" onClick={() => void addRepository(renderer)} testId="add-project" />
  return (
    <Menu
      open={open}
      onOpenChange={setOpen}
      align="start"
      width={288}
      testId="add-project"
      trigger={() => <SidebarIconButton quiet icon={N.plus} size="sm" glyph={15} label="Add project" tooltip={open ? undefined : 'Add project'} active={open} />}
    >
      <MenuItem id="repository" testId="add-project-repository" icon={N.folder} label={GROUP_COPY.addMenuRepository} onSelect={() => void addRepository(renderer)} />
      <MenuItem id="group" testId="add-project-group" icon={N.folders} label={GROUP_COPY.addMenuGroup} onSelect={() => void addGroup(renderer)} />
    </Menu>
  )
}

// ---- section label ("Projects", with filter and add) ----

/** The filter's lists: eight rows, and half of the next to say that there are more. */
const FILTER_LIST = MENU.row * 8.5 + MENU.pad

export const SectionLabel = memo(function SectionLabel({ text = 'Projects', projects }: { text?: string; /** The one list filters by project; folders don't need to. */ projects?: readonly Project[] }) {
  const t = useTheme()
  const filter = useNav((s) => s.filter)
  const threads = useNav(() => getState().threads)
  const [menuOpen, setMenuOpen] = useState(false)
  useSidebarRowLease(menuOpen)
  const filtering = isFiltering(filter)
  const summaryPop = usePopOnChange(filtering)
  const agents = threadAgents(threads, filter)
  const several = !!projects && projects.length > 1
  const chosenProject = projects?.find((project) => project.id === filter.project)
  return (
    <div style={{ paddingTop: 10, paddingBottom: 2, ...INSET }}>
      <div style={{ position: 'relative', display: 'flex', alignItems: 'center', height: 30, paddingLeft: 8, paddingRight: 76, gap: 6 }}>
        <Label color={t.textTertiary} size={13} weight={500} truncate>{text}</Label>
        {filtering && (
          <>
            <Label color={muted(t, 0.58)}>·</Label>
            <Label color={tone(t, 0.7)} truncate paintAnimation={summaryPop ? popAnimation() : undefined}>
              {[filterSummary(filter), chosenProject?.name].filter(Boolean).join(' · ')}
            </Label>
          </>
        )}
        {/* Creation affordances stay on screen (muted, brighter under the pointer): Filter and Add project are not hover reveals. */}
        <div style={TRAILING}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Menu
              open={menuOpen}
              onOpenChange={setMenuOpen}
              align="end"
              minWidth={192}
              testId="sidebar-filter"
              trigger={(shown) => <SidebarIconButton quiet icon={N.filter} size="sm" glyph={15} label="Filter threads" tooltip={shown ? undefined : 'Filter threads'} active={filtering || shown} />}
            >
              {(['all', 'pinned', 'working'] as const).map((value) => (
                <MenuItem
                  key={value}
                  id={`show-${value}`}
                  testId={`filter-show-${value}`}
                  label={value === 'all' ? 'All threads' : value === 'pinned' ? 'Pinned' : 'Working'}
                  checked={filter.threads === value}
                  onSelect={() => setNav({ filter: { ...getNav().filter, threads: value } })}
                />
              ))}
              {(several || agents.length > 1) && <MenuSeparator />}
              {/* One line each, with the choice on it: the lists are as long as what someone has, so they open beside the menu and scroll. */}
              {several && (
                <MenuSub id="project" testId="filter-project" label="Project" width={224} maxHeight={FILTER_LIST} trailing={chosenProject && <MenuTrail>{chosenProject.name}</MenuTrail>}>
                  <MenuItem id="project-all" label="All projects" checked={!filter.project} onSelect={() => setNav({ filter: { ...getNav().filter, project: null } })} />
                  {projects!.map((project) => (
                    <MenuItem key={project.id} id={`project-${project.id}`} testId={`filter-project-${project.id}`} label={project.name} checked={filter.project === project.id} onSelect={() => setNav({ filter: { ...getNav().filter, project: project.id } })} />
                  ))}
                </MenuSub>
              )}
              {agents.length > 1 && (
                <MenuSub id="agent" testId="filter-agent" label="Agent" width={192} maxHeight={FILTER_LIST} trailing={filter.agent && <MenuTrail>{providerLabel(filter.agent)}</MenuTrail>}>
                  <MenuItem id="agent-all" label="All agents" checked={!filter.agent} onSelect={() => setNav({ filter: { ...getNav().filter, agent: null } })} />
                  {agents.map((kind) => (
                    <MenuItem key={kind} id={`agent-${kind}`} label={providerLabel(kind)} checked={!!filter.agent && agentKind(filter.agent) === kind} onSelect={() => setNav({ filter: { ...getNav().filter, agent: kind } })} />
                  ))}
                </MenuSub>
              )}
              {filtering && (
                <>
                  <MenuSeparator />
                  <MenuItem id="clear" label="Clear filters" onSelect={() => setNav({ filter: DEFAULT_FILTER })} />
                </>
              )}
            </Menu>
            <MachineFilter />
            <AddProjectButton />
            </div>
        </div>
      </div>
    </div>
  )
})

/** Empty states under "Projects". */
export const MessageRow = memo(function MessageRow({ text, clearFilter }: { text: string; clearFilter?: boolean }) {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 6, paddingLeft: 14, paddingRight: 14, paddingTop: 8, paddingBottom: 8, minWidth: 0 }}>
      {/* `flexShrink` + `minWidth: 0` let the sentence wrap inside the column instead of running out of it. */}
      <Label color={muted(t, clearFilter ? 0.6 : 0.48)} lineHeight={21} style={{ minWidth: 0, flexShrink: 1 }}>{text}</Label>
      {clearFilter && (
        <Button variant="ghost" size="sm" onClick={() => setNav({ filter: DEFAULT_FILTER })}>Show all threads</Button>
      )}
    </div>
  )
})

// ---- project header ----

export const ProjectHeader = memo(function ProjectHeader({
  project,
  first,
  open,
  active,
  status,
  activity,
  hasDraft,
  canMoveUp,
  canMoveDown,
}: {
  project: Project
  first: boolean
  open: boolean
  active: boolean
  status: 'awaiting-approval' | 'running' | 'idle' | null
  activity: ThreadActivityState | undefined
  hasDraft: boolean
  canMoveUp: boolean
  canMoveDown: boolean
}) {
  const t = useTheme()
  const { hover, bind } = useHover()
  const menu = useContextMenu()
  const { renderer } = useGpuix()
  const headerRef = useRef<PublicInstance | null>(null)
  const wasHovered = useWasRevealed(hover)
  const g = useGlass()
  const renaming = useRenamingProject(project.id)
  useSidebarRowLease(renaming)
  const group = isGroupProject(project)
  const [name, setName] = useState(project.name)
  // Esc (and Enter) end the edit before the blur they cause: only the first one counts.
  const finished = useRef(false)
  useEffect(() => { if (renaming) { finished.current = false; setName(project.name) } }, [renaming])
  const finishRename = (save: boolean) => {
    if (finished.current) return
    finished.current = true
    stopProjectRename(project.id)
    const next = save ? renamedProject(name, project.name) : null
    if (next) {
      renameProject(project.id, next).catch((e) => toastProblem(e, { action: 'rename the project', projectId: project.id }))
    }
  }
  const move = (offset: -1 | 1) => {
    const visible = getState()
      .projects.filter((p) => inCurrentSpace(p.id))
      .map((p) => p.id)
      .filter((id) => id !== FREE_CHAT_PROJECT_ID)
    const order = [...getNav().projectOrder.filter((id) => visible.includes(id)), ...visible.filter((id) => !getNav().projectOrder.includes(id)).sort((a, b) => nameOf(a).localeCompare(nameOf(b)))]
    const from = order.indexOf(project.id)
    const to = from + offset
    if (from < 0 || to < 0 || to >= order.length) return
    order.splice(from, 1)
    order.splice(to, 0, project.id)
    setNav({ projectOrder: order })
  }
  return (
    <div style={{ paddingTop: first ? 0 : 8, ...INSET }}>
      <div {...bind} style={{ position: 'relative' }}>
        <div
          testId={`project-${project.id}`}
          aria-label={group ? groupRowLabel(project.name, project.members?.length ?? 0) : project.name}
          ref={headerRef}
          onMouseDown={(e) => { if (!renaming) beginProjectDrag(project.id, e, renderer, (headerRef.current && renderer?.getElementBounds?.(headerRef.current.id)) || null) }}
          onMouseMove={trackProjectDrag}
          onMouseUp={endProjectPending}
          onMouseLeave={(e) => { if (!leftSource(e, renderer)) return; trackProjectDrag(e, true); endProjectPending() }}
          onAuxClick={menu.onAuxClick}
          onClick={() => {
            if (renaming || consumeProjectDrag(project.id)) return
            if (active) toggleProject(project.id)
            else newThread(project.id)
          }}
          style={{
            ...ROW,
            ...(active ? { backgroundColor: accentActive(t) } : hover ? { backgroundColor: accent(t) } : {}),
            ...pressRow(t, active ? accentActive(t) : accent(t)),
          }}
        >
          <div style={{ display: 'flex', width: 16, height: 16, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
            {/* The folder fades back in as the disclosure control leaves. */}
            {!hover && (
              <FadeBack play={wasHovered}>
                <ProjectIcon projectId={project.id} group={group} open={open} color={restingIcon(t)} />
              </FadeBack>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexGrow: 1, minWidth: 0 }}>
            {renaming ? (
              <input
                autoFocus
                value={name}
                aria-label={PROJECT_RENAME_COPY.field}
                onChange={(e) => setName(e.value ?? '')}
                onSubmit={() => finishRename(true)}
                onBlur={() => finishRename(true)}
                onKeyDown={(e) => { if (e.key === 'escape') finishRename(false) }}
                testId={`rename-project-${project.id}`}
                style={{ flexGrow: 1, minWidth: 0, height: 20, paddingLeft: 4, paddingRight: 4, borderRadius: 4, borderWidth: 1, borderColor: t.v('--ring'), backgroundColor: raisedFill(g, t.surface), color: t.text, fontSize: 14 }}
              />
            ) : (
              <Label color={active ? t.text : resting(t)} truncate>
                {project.name}
              </Label>
            )}
            {group && !renaming && <RepoBadge project={project} emphasized={active || hover} />}
            {hasDraft && !renaming && <DraftMarker />}
          </div>
          {!open && status && !hover && (
            <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', flexShrink: 0 }}>
              <StatusGlyph status={status} activity={activity} />
            </div>
          )}
          <PadTween width={PROJECT_PAD} cancelGap={8} />
        </div>
        {/* The folder gives way to the disclosure control on hover; both leave with a fade when the pointer does. */}
        <div
          testId={`project-toggle-${project.id}`}
          role="button"
          aria-label={open ? 'Collapse' : 'Expand'}
          onClick={() => toggleProject(project.id)}
          style={{ position: 'absolute', left: 8, top: 7, width: 16, height: 16, display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: 6, cursor: 'pointer', ...(hover ? {} : { pointerEvents: 'none' }) }}
        >
          <Reveal show={hover} slide={false}>
            <Chevron open={open} color={tone(t, 0.8)} />
          </Reveal>
        </div>
        <div style={TRAILING}>
          {/* A creation affordance: always on screen, muted until the pointer is on it. */}
          <SidebarIconButton icon={N.newThread} size="sm" glyph={15} quiet label="New thread" tooltip="New thread" onClick={() => newThread(project.id)} testId={`project-new-${project.id}`} />
        </div>
      </div>
      {menu.at && (
        <ContextMenu at={menu.at} onClose={menu.close} testId="project-menu">
          <MenuItem id="new" icon={N.newThread} label="New thread" onSelect={() => newThread(project.id)} />
          <MenuItem id="resume" icon={N.clock} label="Resume session" onSelect={() => setNav({ sessions: { projectId: project.id } })} />
          <MenuItem id="rename" testId="project-menu-rename" icon={N.pencil} label={PROJECT_RENAME_COPY.menu} onSelect={() => startProjectRename(project.id)} />
          <LogoMenuItem projectId={project.id} row={headerRef} at={menu.at} />
          {group && <MenuItem id="repositories" testId="project-menu-repositories" icon={N.folders} label={GROUP_COPY.repositoriesMenuItem} onSelect={() => showDialog({ kind: 'repositories', projectId: project.id })} />}
          {(canMoveUp || canMoveDown) && (
            <>
              <MenuSeparator />
              <MenuItem id="up" icon={N.arrowUp} label="Move up" disabled={!canMoveUp} onSelect={() => move(-1)} />
              <MenuItem id="down" icon={N.arrowDown} label="Move down" disabled={!canMoveDown} onSelect={() => move(1)} />
            </>
          )}
          <MoveToSpaceMenu project={project} />
          {canProvision(project.id) && <MenuItem id="provision" testId="project-menu-provision" icon={N.laptop} label={PROVISION_COPY.menu} onSelect={() => showDialog({ kind: 'provision', projectId: project.id })} />}
          <MenuSeparator />
          <MenuItem
            id="remove"
            testId="project-menu-remove"
            icon={N.trash}
            label="Remove project"
            destructive
            onSelect={() => void removeProject(project.id).catch((e) => toastProblem(e, { action: 'remove the project', projectId: project.id }))}
          />
        </ContextMenu>
      )}
    </div>
  )
})

const nameOf = (id: string) => getState().projects.find((p) => p.id === id)?.name ?? id

// ---- thread rows ----

/** The one list's second line: the folder stands under the harness, the name under the title. A chat without a project has no folder. */
function ProjectText({ thread, name }: { thread: Thread; name: string }) {
  const t = useTheme()
  return (
    <>
      <div style={{ display: 'flex', width: 16, justifyContent: 'center', flexShrink: 0, marginRight: 2 }}>{thread.project_id !== FREE_CHAT_PROJECT_ID && <ProjectIcon projectId={thread.project_id} group={!!thread.members?.length} size={12} color={t.iconTertiary} />}</div>
      <Label color={t.textTertiary} size={12} lineHeight={16} truncate style={{ flexShrink: 1, minWidth: 0 }}>{name}</Label>
    </>
  )
}

export const ThreadRow = memo(function ThreadRow({
  thread,
  depth,
  childCount,
  childrenOpen,
  nested,
  placed = false,
  project,
  done = false,
  last = false,
  rails = 0,
  selected,
  activity,
  unread,
  hasDraft,
  onToggleChildren,
}: {
  thread: Thread
  depth: number
  childCount: number
  childrenOpen: boolean
  nested: boolean
  placed?: boolean
  /** The one list names the project, before the place. */
  project?: string
  /** In Done: quieter, and its actions take it back or archive it. */
  done?: boolean
  last?: boolean
  rails?: number
  selected: boolean
  activity: ThreadActivityState | undefined
  unread: boolean
  hasDraft: boolean
  onToggleChildren: (id: string, open: boolean) => void
}) {
  const t = useTheme()
  const g = useGlass()
  const tall = placed || project !== undefined
  const { hover, bind } = useHover()
  const menu = useContextMenu()
  const [renaming, setRenaming] = useState(false)
  useSidebarRowLease(renaming)
  // A row hovered for a moment fetches its thread's first page, so the click draws it at once (#248).
  useEffect(() => {
    if (!hover) return
    const timer = setTimeout(() => prefetchThread(thread.id, (thread as StateThread).machineId), PREFETCH_HOVER_MS)
    return () => clearTimeout(timer)
  }, [hover, thread.id])
  const [title, setTitle] = useState(thread.title)
  // Where it runs is the row's second line (`PlaceText`). Greyed while the machine that keeps it is
  // offline (design §5.2), a sandbox thread too: it can't be reached then.
  const remote = thread as StateThread
  const splitRoot = useSplitRoot(), focusedPane = useFocusedPane()
  const inSplit = collectThreadPanes(splitRoot).some((pane) => pane.threadId === thread.id)
  const { renderer } = useGpuix()
  const rowRef = useRef<PublicInstance | null>(null)
  const badge = pendingBadge(thread.status, useNav((s) => s.pending[thread.id]))
  // Marked done after it failed or finished: its dot has said what it had to.
  const status = thread.done_at && thread.status === 'failed' ? 'idle' : thread.status
  const news = unread && !thread.done_at
  /** At work, waiting on someone, failed or unread: its glyph says so, and its title is as bright as the open thread's. */
  const hasGlyph = status !== 'idle' || !!activity || news || !!badge
  const step = done ? 'done' : doneStep(thread)
  /** At work there is nothing to finish: its loader keeps its place beside the pin. */
  const busy = step === 'busy' && hasGlyph
  const reveal = hover && !renaming
  const now = useMinute()
  const pendingPop = usePopOnChange(!!badge)
  const wasRevealed = useWasRevealed(reveal)
  /** What the title's end needs: the actions, a state's glyph, or the age, which has the second line's end where there is one. */
  const trailing = reveal ? ACTIONS_PAD : hasGlyph || thread.pinned ? GLYPH_PAD : tall ? 16 : AGE_PAD
  const worktree = thread.worktree && !thread.sandbox && project === undefined && <Icon source={N.worktree} size={12} color={muted(t, 0.55)} />
  const age = <FadeBack play={wasRevealed}><Label color={tall ? t.textTertiary : muted(t, 0.62)} size={12} lineHeight={16}>{relativeTime(thread.updated_at, now)}</Label></FadeBack>
  const tree = useRowTree({ depth, last, rails, open: nested && childrenOpen && childCount > 0, toggle: childCount > 0, anchor: 15, flat: project !== undefined })
  const commitRename = () => {
    setRenaming(false)
    const next = title.trim()
    if (next && next !== thread.title) void updateThread(thread.id, { title: next }).catch((e) => toastProblem(e, { action: 'rename the thread', projectId: thread.project_id }))
    else setTitle(thread.title)
  }
  return (
    <div style={{ position: 'relative', ...INSET, ...(tall ? { paddingBottom: PLACED_GAP } : {}) }}>
      <div {...bind} style={{ position: 'relative' }}>
        <div
          testId={`thread-${thread.id}`}
          ref={rowRef}
          onMouseDown={e => beginThreadDrag(thread.id, e, () => renderer?.clearSelection?.(), { title: thread.title || 'Untitled', kind: thread.provider.kind, bounds: () => (rowRef.current ? renderer?.getElementBounds?.(rowRef.current.id) : null) ?? null })}
          onMouseMove={trackThreadDrag}
          onMouseUp={finishSplitDrag}
          onAuxClick={menu.onAuxClick}
          onClick={() => {
            if (!consumeThreadDrag(thread.id) && !renaming) openThread(thread.id)
          }}
          style={{
            ...ROW,
            ...(tall ? PLACED : {}),
            paddingLeft: markX(depth, project !== undefined, childCount > 0),
            paddingRight: 0,
            overflow: 'hidden',
            userSelect: 'none',
            ...(selected ? { backgroundColor: accentActive(t) } : reveal ? { backgroundColor: accent(t) } : {}),
            ...(remote.offline ? { opacity: 0.6 } : {}),
            ...pressRow(t, selected ? accentActive(t) : accent(t)),
          }}
        >
          <Lines mark={<Mark kind={thread.provider.kind} tall={tall} />} place={tall && (
            <>
              {project !== undefined && <ProjectText thread={thread} name={project} />}
              {/* The project keeps its room: a long line cuts the place first, down to its icon. */}
              <div style={{ display: 'flex', flexGrow: 1, flexShrink: project === undefined ? 1 : 1000, minWidth: placed ? 12 : 0, overflow: 'hidden', paddingLeft: project === undefined ? 0 : 2 }}>
                {placed && <PlaceText lead={project === undefined} bare={project !== undefined} thread={remote} testId={thread.sandbox ? `sandbox-${thread.id}` : `machine-${thread.id}`} />}
              </div>
              {worktree}
              {!reveal && thread.status !== 'running' && age}
              <PadTween width={reveal ? ACTIONS_PAD - 6 : 2} />
            </>
          )}>
            {renaming ? (
              <input
                autoFocus
                value={title}
                onChange={(e) => setTitle(e.value ?? '')}
                onSubmit={commitRename}
                onBlur={commitRename}
                onKeyDown={(e) => {
                  if (e.key === 'escape') {
                    setTitle(thread.title)
                    setRenaming(false)
                  }
                }}
                testId={`rename-${thread.id}`}
                style={{ flexGrow: 1, minWidth: 0, height: 20, paddingLeft: 4, paddingRight: 4, borderRadius: 4, borderWidth: 1, borderColor: t.v('--ring'), backgroundColor: raisedFill(g, t.surface), color: t.text, fontSize: 14 }}
              />
            ) : (
              <TitleSwap text={thread.coordinator_project_id ? 'Open coordinator' : thread.title || 'Untitled'}>
                <MarqueeLabel hover={hover} text={thread.coordinator_project_id ? 'Open coordinator' : thread.title || 'Untitled'} color={selected || hasGlyph ? t.text : done ? quiet(t) : resting(t)} />
              </TitleSwap>
            )}
            {hasDraft && !renaming && <DraftMarker />}
            {/* The title keeps its room: with the pin and archive buttons showing, the badge is what gets cut (ellipsis). */}
            {badge && (
              <Label color={amberText(t)} size={10} weight={500} truncate style={{ flexShrink: 8, minWidth: 0 }} paintAnimation={pendingPop ? popAnimation() : undefined}>
                {badge}
              </Label>
            )}
            {tall && <PadTween width={trailing - 8} />}
          </Lines>
          {!tall && worktree}
          {/* The trailing padding, less the row's 8px gap: the actions, a state's glyph, or the age. */}
          {!tall && <PadTween width={trailing - 8} />}
        </div>
        {childCount > 0 && (
          <ChildToggle
            depth={depth}
            open={childrenOpen}
            onToggle={() => onToggleChildren(thread.id, !childrenOpen)}

            testId={`children-${thread.id}`}
            label={`${childrenOpen ? 'Collapse' : 'Expand'} ${childCount} nested ${childCount === 1 ? 'thread' : 'threads'} of ${thread.title || 'Untitled'}`}
          />
        )}
        {/* The resting glyph and the hover actions share the row's right edge: the glyph fades back in as the actions fade out. The glyph box stays
            mounted so a status change cross-swaps (`StatusGlyph`); it is passive, so the actions above it keep the pointer. */}
        {!tall && !reveal && !hasGlyph && !thread.pinned && (
          <div style={{ position: 'absolute', top: 0, bottom: 0, right: 8, display: 'flex', alignItems: 'center', pointerEvents: 'none' }}>
            {age}
          </div>
        )}
        {(!reveal || busy) && (
          <div style={{ position: 'absolute', top: 0, height: ROW.height, right: 8, display: 'flex', alignItems: 'center', pointerEvents: 'none' }}>
            <FadeBack play={wasRevealed && !busy} style={{ width: 15 }}>
              <StatusGlyph status={badge ? 'awaiting-approval' : status} activity={activity} unread={news} pinned={thread.pinned} />
            </FadeBack>
          </div>
        )}
        <div style={{ position: 'absolute', top: 0, ...(busy ? { height: ROW.height } : { bottom: 0 }), right: 6, display: 'flex', alignItems: 'center' }}>
          <Reveal show={reveal}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {done ? <SidebarIconButton icon={N.undo} size="sm" glyph={15} label="Move back" tooltip="Move back" testId={`move-back-${thread.id}`} onClick={() => moveBack(thread)} /> : <SidebarIconButton
                icon={thread.pinned ? N.pinFilled : N.pin}
                size="sm"
                glyph={15}
                label={thread.pinned ? 'Unpin' : 'Pin'}

                testId={`pin-${thread.id}`}
                onClick={() => void updateThread(thread.id, { pinned: !thread.pinned }).catch((e) => toastProblem(e, { action: thread.pinned ? 'unpin the thread' : 'pin the thread', projectId: thread.project_id }))}
              />}
              {step === 'busy' ? <div style={{ width: CONTROL.sm.height }} />
              : step === 'ready' ? <SidebarIconButton icon={N.circleCheck} size="sm" glyph={15} label="Mark as done" tooltip="Mark as done" testId={`done-${thread.id}`} onClick={() => void markDone(thread)} />
              : <SidebarIconButton
                icon={N.archive}
                size="sm"
                glyph={15}
                label="Archive"

                testId={`archive-${thread.id}`}
                onClick={() => void archiveThread(thread.id).catch((e) => toastProblem(e, { action: 'archive the thread', projectId: thread.project_id }))}
              />}
            </div>
          </Reveal>
        </div>
      </div>
      {nested && <TreeLines shape={tree} />}
      {menu.at && (
        <ContextMenu at={menu.at} onClose={menu.close} testId="thread-menu">
          {/* What the project's folder offers in the other sidebar. */}
          {project !== undefined && thread.project_id !== FREE_CHAT_PROJECT_ID && (
            <>
              <MenuSub id="project" testId="thread-menu-project" iconNode={<ProjectIcon menu projectId={thread.project_id} group={!!thread.members?.length} />} label={project}>
                <MenuItem id="new-in-project" testId="thread-menu-new" icon={N.newThread} label="New thread" onSelect={() => newThread(thread.project_id)} />
                <MenuItem id="project-archived" testId="thread-menu-archived" icon={N.archive} label="Archived threads" onSelect={() => setNav({ archived: { projectId: thread.project_id } })} />
                <LogoMenuItem projectId={thread.project_id} row={rowRef} at={menu.at} />
              </MenuSub>
              <MenuSeparator />
            </>
          )}
          <MenuItem
            id="rename"
            icon={N.pencil}
            label="Rename thread"
            onSelect={() => {
              setTitle(thread.title)
              setRenaming(true)
            }}
          />
          <MenuItem
            id="pin"
            icon={thread.pinned ? N.pinFilled : N.pin}
            label={thread.pinned ? 'Unpin' : 'Pin'}
            onSelect={() => void updateThread(thread.id, { pinned: !thread.pinned })}
          />
          {step === 'ready' && <MenuItem id="done" testId="thread-menu-done" icon={N.circleCheck} label="Mark as done" shortcut={selected ? '⌘⇧D' : undefined} onSelect={() => void markDone(thread)} />}
          {step === 'done' && <MenuItem id="move-back" testId="thread-menu-move-back" icon={N.undo} label="Move back" shortcut={selected ? '⌘⇧D' : undefined} onSelect={() => moveBack(thread)} />}
          {!thread.coordinator_project_id && (
            <MenuItem id="keep-out-of-older" testId="thread-menu-keep-out-of-older" icon={N.clock} label={thread.keep_out_of_older ? 'Move to Done when inactive' : 'Keep in list when inactive'} onSelect={() => void updateThread(thread.id, { keep_out_of_older: !thread.keep_out_of_older }).catch((e) => toastProblem(e, { action: 'update the thread', projectId: thread.project_id }))} />
          )}
          {!thread.sandbox && <MenuItem id="handoff" icon={N.handoff} label="Hand off to another agent" onSelect={() => setNav({ handoff: { threadId: thread.id, target: null } })} />}
          {!thread.sandbox && forkTargetsOf(remote).length > 0 && <MenuItem id="fork-machine" icon={N.worktree} label="Fork to another machine…" onSelect={() => showDialog({ kind: 'fork', threadId: thread.id, ...(remote.machineId ? { machineId: remote.machineId } : {}) })} />}
          {!thread.sandbox && !thread.moved && forkTargetsOf(remote).length > 0 && <MenuItem id="move-machine" icon={N.laptop} label="Continue on another machine…" onSelect={() => showDialog({ kind: 'move', threadId: thread.id, ...(remote.machineId ? { machineId: remote.machineId } : {}) })} />}
          <MenuSeparator />
          <MenuItem id="right" icon={N.splitRight} label="Open to the right" disabled={!canOpenInSplit(thread.id, 'horizontal')} onSelect={() => { openThreadInSplit(thread.id, 'horizontal') }} />
          <MenuItem id="below" icon={N.splitDown} label="Open below" disabled={!canOpenInSplit(thread.id, 'vertical')} onSelect={() => { openThreadInSplit(thread.id, 'vertical') }} />
          <SandboxMenuItems thread={thread} lead />
          <MenuSeparator />
          {thread.worktree && !thread.sandbox && <MenuItem id="cleanup" icon={N.worktree} label="Remove worktree…" onSelect={() => showDialog({ kind: 'worktree', threadId: thread.id, ...(remote.machineId ? { machineId: remote.machineId } : {}) })} />}
          {thread.worktree && !thread.sandbox && <MenuItem id="branch" icon={N.branch} label={thread.worktree.branch} disabled onSelect={() => {}} />}
          <MenuItem id="archive" icon={N.archive} label="Archive" onSelect={() => void archiveThread(thread.id).catch((e) => toastProblem(e, { action: 'archive the thread', projectId: thread.project_id }))} />
        </ContextMenu>
      )}
    </div>
  )
})

/** Working, done, failed or stopped, for either kind of child (`rowPhase`). */
export function rowPhase(thread: Thread): SubagentPhase {
  if (thread.subagent) return subagentThreadPhase(thread)
  const { phase } = childState(thread)
  return phase === 'working' || phase === 'waiting' ? 'working' : phase === 'done' ? 'done' : phase === 'failed' ? 'failed' : 'stopped'
}

/** Indentation stops growing here; deeper rows keep the cap. */
const MAX_DEPTH = 3

/**
 * A subagent or delegated child nested under its parent. It shows while it
 * works and while it is open; when it finishes it holds its check for 600ms,
 * then leaves.
 */
export const ChildRow = memo(function ChildRow({
  thread,
  depth,
  childCount,
  childrenOpen,
  placed = false,
  project,
  last = false,
  rails = 0,
  selected,
  onToggleChildren,
}: {
  thread: Thread
  /** In the one list. Its parent's line names the project already, so the agent's says where it runs when there is that to say. */
  project?: string
  depth: number
  childCount: number
  childrenOpen: boolean
  placed?: boolean
  last?: boolean
  rails?: number
  selected: boolean
  onToggleChildren: (id: string, open: boolean) => void
}) {
  const t = useTheme()
  const { hover, bind } = useHover()
  const menu = useContextMenu()
  const { renderer } = useGpuix()
  const rowRef = useRef<PublicInstance | null>(null)
  const info = (thread.subagent ?? thread.delegation)!
  const tall = placed || project !== undefined
  const machineId = (thread as StateThread).machineId
  const delegated = !thread.subagent
  const phase = rowPhase(thread)
  const working = phase === 'working'
  const level = Math.min(depth, MAX_DEPTH)
  const completedAt = info.completed_at ? Date.parse(info.completed_at) : NaN
  // The hold elapsed (or Dismiss was pressed): the row collapses, then is dismissed.
  // Viewing the row, or it working again, stops the leave.
  const [leaveAsked, setLeaveAsked] = useState(false)
  const leaving = leaveAsked && !working && !selected
  useSidebarRowLease(leaving || (!working && !selected))
  if (leaveAsked && working) setLeaveAsked(false)

  // A finished row that is not open holds its check, then leaves.
  useEffect(() => {
    if (working || selected || leaveAsked) return
    const age = Number.isFinite(completedAt) ? Date.now() - completedAt : SUBAGENT_SIDEBAR_HOLD_MS
    const hold = Math.min(SUBAGENT_SIDEBAR_HOLD_MS, Math.max(0, SUBAGENT_SIDEBAR_HOLD_MS - age))
    const timer = setTimeout(() => setLeaveAsked(true), hold)
    return () => clearTimeout(timer)
  }, [working, selected, leaveAsked, completedAt, thread.id])

  const reveal = hover && !working && !leaving
  const badge = pendingBadge(thread.status, useNav((s) => s.pending[thread.id]))
  const pendingPop = usePopOnChange(!!badge)
  const wasRevealed = useWasRevealed(reveal)
  const tree = useRowTree({ depth: level, last, rails, open: childrenOpen && childCount > 0, toggle: childCount > 0, anchor: 15, flat: project !== undefined })
  const body = (
    <div style={{ position: 'relative', ...INSET, ...(tall ? { paddingBottom: PLACED_GAP } : {}) }}>
      <div {...bind} style={{ position: 'relative' }}>
        <div
          testId={`child-${thread.id}`}
          ref={rowRef}
          onMouseDown={e => beginThreadDrag(thread.id, e, () => renderer?.clearSelection?.(), { title: thread.title || 'Untitled', kind: thread.provider.kind, bounds: () => (rowRef.current ? renderer?.getElementBounds?.(rowRef.current.id) : null) ?? null })}
          onMouseMove={trackThreadDrag}
          onMouseUp={finishSplitDrag}
          onAuxClick={menu.onAuxClick}
          onClick={() => { if (!consumeThreadDrag(thread.id)) openThread(thread.id, machineId) }}
          style={{
            ...ROW,
            ...(tall ? PLACED : {}),
            paddingLeft: markX(level, project !== undefined, childCount > 0),
            paddingRight: GLYPH_PAD,
            overflow: 'hidden',
            ...(selected ? { backgroundColor: accentActive(t) } : hover ? { backgroundColor: accent(t) } : {}),
            ...pressRow(t, selected ? accentActive(t) : accent(t)),
          }}
        >
          <Lines mark={<Mark kind={thread.provider.kind} tall={tall} />} place={placed ? <PlaceText lead bare={project !== undefined} thread={thread as StateThread} testId={thread.sandbox ? `sandbox-${thread.id}` : `machine-${thread.id}`} /> : project !== undefined && <ProjectText thread={thread} name={project} />}>
            {/* As strong as any thread: the indent says whose it is, and a dimmed row reads as one whose machine is offline. */}
            <MarqueeLabel hover={hover} text={thread.title || (delegated ? 'Agent' : 'Subagent')} color={selected || working || badge ? t.text : resting(t)} />
            {/* The title keeps its room: with the pin and archive buttons showing, the badge is what gets cut (ellipsis). */}
            {badge && (
              <Label color={amberText(t)} size={10} weight={500} truncate style={{ flexShrink: 8, minWidth: 0 }} paintAnimation={pendingPop ? popAnimation() : undefined}>
                {badge}
              </Label>
            )}
          </Lines>
        </div>
        {childCount > 0 && (
          <ChildToggle
            depth={level}
            open={childrenOpen}
            onToggle={() => onToggleChildren(thread.id, !childrenOpen)}

            testId={`children-${thread.id}`}
            label={`${childrenOpen ? 'Collapse' : 'Expand'} ${childCount} nested ${delegated ? 'agent' : 'subagent'}${childCount === 1 ? '' : 's'}`}
          />
        )}
        {working && (
          <div testId={`child-working-${thread.id}`} style={{ position: 'absolute', top: 0, height: ROW.height, right: 8, display: 'flex', alignItems: 'center', pointerEvents: 'none' }}>
            <StatusGlyph status={badge ? 'awaiting-approval' : 'running'} />
          </div>
        )}
        {!reveal && !working && (
          <div style={{ position: 'absolute', top: 0, height: ROW.height, right: 8, display: 'flex', alignItems: 'center', pointerEvents: 'none' }}>
            <FadeBack play={wasRevealed} style={{ width: 15 }} testId={`child-result-${thread.id}`}>
              {phase === 'failed' ? (
                <Dot color={t.red} />
              ) : phase === 'stopped' ? (
                <Icon source={N.stop} size={8} color={muted(t, 0.45)} />
              ) : (
                <Icon source={N.check} size={12} color={muted(t, 0.55)} />
              )}
            </FadeBack>
          </div>
        )}
        <div style={{ position: 'absolute', top: 0, height: ROW.height, right: 6, display: 'flex', alignItems: 'center' }}>
          <Reveal show={reveal}>
            <SidebarIconButton icon={N.x} size="sm" glyph={15} label="Dismiss" tooltip="Dismiss" onClick={() => setLeaveAsked(true)} />
          </Reveal>
        </div>
      </div>
      <TreeLines shape={tree} />
      {menu.at && (
        <ContextMenu at={menu.at} onClose={menu.close} testId="child-menu">
          <MenuItem id="open" label="Open" onSelect={() => openThread(thread.id, machineId)} />
          <MenuItem id="parent" icon={N.backToParent} label="Open parent" onSelect={() => thread.parent_thread_id && openThread(thread.parent_thread_id, parentMachineOf(thread))} />
          {working && !delegated && thread.subagent?.capabilities?.stop !== false && (
            <MenuItem id="stop" icon={N.stop} label="Stop" onSelect={() => void callThread(thread.id, 'tasks.stop', { thread_id: thread.id }).catch((e) => toastProblem(e, { action: 'stop the agent', projectId: thread.project_id }))} />
          )}
          {canStopDelegation(thread) && (
            <MenuItem id="stop-delegated" icon={N.stop} label="Stop" onSelect={() => void callThread(thread.id, 'threads.interrupt', { thread_id: thread.id }).catch((e) => toastProblem(e, { action: 'stop the agent', projectId: thread.project_id }))} />
          )}
          {delegated && <MenuItem id="archive" icon={N.archive} label="Archive" onSelect={() => void archiveThread(thread.id).catch((e) => toastProblem(e, { action: 'archive the thread', projectId: thread.project_id }))} />}
        </ContextMenu>
      )}
    </div>
  )
  return leaving ? (
    <div testId={`leaving-${thread.id}`}>
      <Leave height={tall ? PLACED_ROW + PLACED_GAP : ROW.height} onDone={() => dismissChild(thread.id)}>
        {body}
      </Leave>
    </div>
  ) : (
    <div>{body}</div>
  )
})

function dismissChild(id: string) {
  if (getNav().dismissed[id]) return
  setNav({ dismissed: { ...getNav().dismissed, [id]: true } })
}

export const CreateCoordinatorRow = memo(function CreateCoordinatorRow({ project }: { project: Project }) {
  const t = useTheme()
  return (
    <div style={{ ...INSET }}>
      <div
        testId={`create-coordinator-${project.id}`}
        onClick={() => newThread(project.id, 'coordinator')}
        style={{ ...ROW, paddingLeft: THREAD_LABEL, hover: { backgroundColor: accent(t) }, ...pressRow(t, accent(t)) }}
      >
        <Label color={quiet(t)} truncate>
          Create coordinator
        </Label>
      </div>
    </div>
  )
})

/** A machine's copy of the project whose folder is gone there (every repository deleted): add it again, or remove it. */
export const GoneCopyRow = memo(function GoneCopyRow({ project, copy }: { project: Project; copy: GoneCopy }) {
  const hub = machineHub()
  const words = goneCopyCopy({ machineName: hub.set.displayName(copy.machineId) ?? copy.machineId, isLocal: copy.machineId === hub.localMachineId })
  const [setup, setSetup] = useState(false)
  const [removing, setRemoving] = useState(false)
  const remove = () => {
    setRemoving(true)
    void removeProjectCopy(copy.projectId, copy.machineId)
      .catch((e) => toastProblem(e, { action: 'remove the project', projectId: copy.projectId }))
      .finally(() => setRemoving(false))
  }
  return (
    <div style={{ paddingTop: 4, paddingBottom: 4, ...INSET }}>
      <ProblemRow
        tone="warning"
        testId={`gone-copy-${copy.machineId}-${copy.projectId}`}
        title={words.title}
        body={words.body}
        primary={{ label: words.addAgain, onClick: () => setSetup(true) }}
        secondary={{ label: words.remove, onClick: remove, busy: removing }}
      />
      {setup && (
        <MachineSetupSheet
          projectId={project.id}
          targetId={copy.machineId}
          close={() => setSetup(false)}
          onReady={() => hub.refreshMachineLists(copy.machineId)}
        />
      )}
    </div>
  )
})

/** The Done group's disclosure: what the reader finished and what went quiet, collapsed until opened (remembered per project). */
export const OlderRow = memo(function OlderRow({ projectId, open, onToggle }: { projectId: string; open: boolean; onToggle: (id: string) => void }) {
  const t = useTheme()
  return (
    <div style={{ ...INSET }}>
      <div
        testId={`older-${projectId}`}
        onClick={() => onToggle(projectId)}
        style={{ ...ROW, paddingLeft: THREAD_X, hover: { backgroundColor: accent(t) }, ...pressRow(t, accent(t)) }}
      >
        <div style={{ display: 'flex', width: 16, justifyContent: 'center', flexShrink: 0 }}>
          <Chevron open={open} size={12} color={muted(t, 0.65)} />
        </div>
        <Label color={quiet(t)} size={13} truncate>
          Done
        </Label>
      </div>
    </div>
  )
})

/** The one list's Done, at its foot: how many, and a chevron that opens them. */
export const ShelfRow = memo(function ShelfRow({ id, title, count, open, onToggle }: { id: string; title: string; count: number; open: boolean; onToggle: (id: string) => void }) {
  const t = useTheme()
  return (
    <div style={INSET}>
      <div testId={`shelf-${id}`} role="button" aria-expanded={open} onClick={() => onToggle(id)} style={{ ...ROW, hover: { backgroundColor: accent(t) }, ...pressRow(t, accent(t)) }}>
        <div style={{ display: 'flex', width: 16, justifyContent: 'center', flexShrink: 0 }}><Chevron open={open} size={12} color={muted(t, 0.65)} /></div>
        <Label color={quiet(t)} size={13} style={{ flexGrow: 1 }}>{title}</Label>
        <Label color={t.textTertiary} size={12} lineHeight={16}>{String(count)}</Label>
      </div>
    </div>
  )
})

/** The last row of a project with archived threads: opens their list. */
export const ArchivedRow = memo(function ArchivedRow({ projectId }: { projectId: string }) {
  const t = useTheme()
  return (
    <div style={{ ...INSET }}>
      <div
        testId={`archived-${projectId}`}
        onClick={() => setNav({ archived: { projectId } })}
        style={{ ...ROW, paddingLeft: THREAD_X, hover: { backgroundColor: accent(t) }, ...pressRow(t, accent(t)) }}
      >
        <div style={{ display: 'flex', width: 16, justifyContent: 'center', flexShrink: 0 }}><Icon source={N.archive} size={12} color={muted(t, 0.65)} /></div>
        <Label color={quiet(t)} size={13} truncate>
          Archived
        </Label>
      </div>
    </div>
  )
})

export const MoreRow = memo(function MoreRow({ projectId, count, showAll, onToggle, older = false }: { projectId: string; count: number; showAll: boolean; onToggle: (id: string) => void; older?: boolean }) {
  const t = useTheme()
  return (
    <div style={{ ...INSET }}>
      <div testId={`${older ? 'older-more' : 'more'}-${projectId}`} onClick={() => onToggle(projectId)} style={{ ...ROW, paddingLeft: THREAD_LABEL, hover: { backgroundColor: accent(t) }, ...pressRow(t, accent(t)) }}>
        <Label color={quiet(t)} truncate>{showAll ? 'Show less' : `Show ${count} more`}</Label>
      </div>
    </div>
  )
})

/** A space without projects (`spaces.md` §7.9): a compact `Empty`, left-aligned in the panel inset. */
export const EmptySpaceRow = memo(function EmptySpaceRow({ onlySpace }: { onlySpace: boolean }) {
  const t = useTheme()
  const onAddProject = useAddProject()
  return (
    <div testId="empty-space" style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 10, paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8, minWidth: 0 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
        <Label color={t.text} size={13} lineHeight={19.5} weight={500}>{SPACE_COPY.emptyTitle}</Label>
        {!onlySpace && <Label color={t.textSecondary} size={12} lineHeight={18} style={{ minWidth: 0, flexShrink: 1 }}>{SPACE_COPY.emptyDescription}</Label>}
      </div>
      <Button size="sm" testId="empty-space-add" onClick={() => void onAddProject()}>{SPACE_COPY.emptyAction}</Button>
    </div>
  )
})

export const NoThreadsRow = memo(function NoThreadsRow() {
  const t = useTheme()
  return (
    <div style={{ ...INSET }}>
      <div style={{ display: 'flex', alignItems: 'center', paddingLeft: 32, paddingRight: 8, paddingTop: 4, paddingBottom: 4 }}>
        <Label color={muted(t, 0.48)} lineHeight={20}>
          No threads yet
        </Label>
      </div>
    </div>
  )
})

/** The Recents disclosure (free chats). */
export const RecentsHeader = memo(function RecentsHeader({ open }: { open: boolean }) {
  const t = useTheme()
  return (
    <div style={{ paddingTop: 12, ...INSET }}>
      <div
        testId="recents"
        onClick={() => toggleProject(FREE_CHAT_PROJECT_ID)}
        style={{ ...ROW, gap: 4, hover: { backgroundColor: accent(t) }, ...pressRow(t, accent(t)) }}
      >
        <Label color={t.textTertiary} size={13} weight={500}>Recents</Label>
        <Chevron open={open} size={12} color={muted(t, 0.65)} />
      </div>
    </div>
  )
})
