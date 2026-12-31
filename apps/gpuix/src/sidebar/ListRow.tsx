// A row of the one-list sidebar (`oneList.ts`), T3 Code's card: whose project and what it wants, the title, then where it runs
// with its agents, pull request and harness. A thread that wants the reader keeps full ink; the rest step back.
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { memo, useEffect, useRef, useState } from 'react'
import { resolvePrStateKind } from '../../../../packages/kybern-client/src/pullRequests.ts'
import { spaceInitials } from '../../../../packages/kybern-client/src/spaces.ts'
import { PREFETCH_HOVER_MS } from '../../../../packages/kybern-client/src/threadWarmth.ts'
import { isFreeChatProject, type Project, type PullRequest, type Thread, type ThreadActivityState } from '../../../../packages/kybern-client/src/types.ts'
import { UI_HUES, UI_HUE_TILE, UI_HUE_WASH, type UiHue } from '../../../../packages/kybern-client/src/ui/hues.ts'
import { relativeTime } from '@/lib/format'
import { Icon } from '../icons.tsx'
import { MatrixLoader } from '../MatrixLoader.tsx'
import { PlaceText } from '../machines/ThreadMachine.tsx'
import { Chevron } from '../motion/Chevron.tsx'
import { archiveThread, updateThread } from '../nav/actions.ts'
import { N } from '../nav/glyphs.ts'
import { newThread, openThread } from '../nav/history.ts'
import { MenuItem, MenuSeparator } from '../nav/overlay.tsx'
import { setNav, useNav } from '../nav/store.ts'
import { raisedFill, useGlass } from '../platform/glass.ts'
import { toastProblem } from '../problems/toast.ts'
import { G } from '../pulls/detail/glyphs.ts'
import { pressRow } from '../shell/motion.ts'
import { beginThreadDrag, consumeThreadDrag, finishSplitDrag, trackThreadDrag } from '../split/Workspace.tsx'
import { prefetchThread, type StateThread } from '../state.ts'
import type { Theme } from '../theme.ts'
import { T } from '../transcript/glyphs.ts'
import { alpha } from '../transcript/kit.tsx'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import { useMinute } from './minute.ts'
import { FadeBack, MarqueeLabel, PadTween, Reveal, TitleSwap } from './motion.tsx'
import { listStatus, type ListStatus } from './oneList.ts'
import { ACTIONS_PAD, amberText, DraftMarker, SidebarIconButton, ThreadMenu, useContextMenu, useHover, useWasRevealed } from './rows.tsx'
import { accent, accentActive, INSET, LIST_ROW, LIST_ROW_SHORT, resting, ROW } from './rowStyle.ts'
import { useSidebarRowLease } from './Window.tsx'

/** A project's initials on its own colour, so a list of many projects still sorts at a glance. */
function ProjectTile({ project, hue }: { project: Project | undefined; hue: UiHue | undefined }) {
  const t = useTheme()
  const box = { width: 16, height: 16, borderRadius: 4, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' } as const
  if (!project || !hue) return <div style={{ ...box, borderWidth: 1, borderColor: t.borderLight }} />
  return <div style={{ ...box, backgroundColor: alpha(UI_HUE_TILE[hue], UI_HUE_WASH[t.variant]) }}>
    <Label color={UI_HUES[t.variant][hue]} size={8.5} lineHeight={11} weight={600}>{spaceInitials(project.name)}</Label>
  </div>
}

const statusColor = (t: Theme, tone: ListStatus['tone']) => tone === 'waiting' ? amberText(t) : tone === 'failed' ? t.red : tone === 'done' ? t.green : t.textTertiary

function Status({ status }: { status: ListStatus }) {
  const t = useTheme()
  const color = statusColor(t, status.tone)
  return <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
    {status.word === 'Working' ? <MatrixLoader cycle={1600} /> : <Icon source={status.tone === 'waiting' ? G.message : status.tone === 'failed' ? G.xCircle : status.tone === 'done' ? G.checkCircle : N.clock} size={12} color={color} />}
    <Label color={color} size={12} lineHeight={16}>{status.word}</Label>
  </div>
}

/** What the thread has going, and whose it is. */
function Facts({ thread, pull, agents }: { thread: Thread; pull: PullRequest | undefined; agents: number }) {
  const t = useTheme()
  const kind = pull ? resolvePrStateKind(pull, pull.merge_state_status) : null
  const color = kind === 'merged' ? t.merged : kind === 'open' ? t.green : kind === 'conflicts' ? t.red : t.textTertiary
  return <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0, pointerEvents: 'none' }}>
    {agents > 0 && <div aria-label={`${agents} agents at work`} style={{ display: 'flex', alignItems: 'center', gap: 3 }}><Icon source={T.robot} size={12} color={t.textTertiary} /><Label color={t.textTertiary} size={12} lineHeight={16}>{String(agents)}</Label></div>}
    {pull && <div style={{ display: 'flex', alignItems: 'center', gap: 3 }}><Icon source={N.pullRequest} size={12} color={color} /><Label color={color} size={12} lineHeight={16}>{String(pull.number)}</Label></div>}
    <ProviderMark kind={thread.provider.kind} size={12} quiet />
  </div>
}

export const ListRow = memo(function ListRow({ thread, project, hue, slim, placed = false, pull, agents, selected, activity, unread, hasDraft }: {
  thread: Thread
  /** Absent for a chat without a project. */
  project: Project | undefined
  hue: UiHue | undefined
  slim: boolean
  placed?: boolean
  pull: PullRequest | undefined
  agents: number
  selected: boolean
  activity: ThreadActivityState | undefined
  unread: boolean
  hasDraft: boolean
}) {
  const t = useTheme()
  const g = useGlass()
  const { hover, bind } = useHover()
  const menu = useContextMenu()
  const { renderer } = useGpuix()
  const rowRef = useRef<PublicInstance | null>(null)
  const now = useMinute()
  const remote = thread as StateThread
  const status = listStatus(thread, activity, unread, useNav((s) => s.pending[thread.id]))
  const [renaming, setRenaming] = useState(false)
  const [title, setTitle] = useState(thread.title)
  useSidebarRowLease(renaming)
  useEffect(() => {
    if (!hover) return
    const timer = setTimeout(() => prefetchThread(thread.id, remote.machineId), PREFETCH_HOVER_MS)
    return () => clearTimeout(timer)
  }, [hover, thread.id])
  const reveal = hover && !renaming
  const wasRevealed = useWasRevealed(reveal)
  const name = thread.coordinator_project_id ? 'Coordinator' : thread.title || 'Untitled'
  const wants = !!status && status.tone !== 'working'
  const commitRename = () => {
    setRenaming(false)
    const next = title.trim()
    if (next && next !== thread.title) void updateThread(thread.id, { title: next }).catch((e) => toastProblem(e, { action: 'rename the thread', projectId: thread.project_id }))
    else setTitle(thread.title)
  }
  const tile = <ProjectTile project={project} hue={hue} />
  // One item, so the closed room for the actions adds no gap and the age ends where the logo below it does.
  const end = <div style={{ display: 'flex', alignItems: 'center', flexShrink: 0 }}>
    {!reveal && <FadeBack play={wasRevealed} style={{ flexShrink: 0 }}>{status ? <Status status={status} /> : <Label color={t.textTertiary} size={12} lineHeight={16}>{relativeTime(thread.updated_at, now)}</Label>}</FadeBack>}
    <PadTween width={reveal ? ACTIONS_PAD - 16 : 0} />
  </div>
  const heading = renaming ? (
    <input autoFocus value={title} onChange={(e) => setTitle(e.value ?? '')} onSubmit={commitRename} onBlur={commitRename}
      onKeyDown={(e) => { if (e.key === 'escape') { setTitle(thread.title); setRenaming(false) } }} testId={`rename-${thread.id}`}
      style={{ flexGrow: 1, minWidth: 0, height: 20, paddingLeft: 4, paddingRight: 4, borderRadius: 4, borderWidth: 1, borderColor: t.v('--ring'), backgroundColor: raisedFill(g, t.surface), color: t.text, fontSize: 14 }} />
  ) : <TitleSwap text={name}><MarqueeLabel hover={hover} text={name} color={selected || wants ? t.text : slim ? t.textSecondary : resting(t)} /></TitleSwap>
  const line = { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } as const
  return (
    <div style={{ position: 'relative', ...INSET }}>
      <div {...bind} style={{ position: 'relative' }}>
        <div
          testId={`thread-${thread.id}`}
          role="button"
          aria-label={[name, project?.name, status?.word].filter(Boolean).join(', ')}
          ref={rowRef}
          onMouseDown={(e) => beginThreadDrag(thread.id, e, () => renderer?.clearSelection?.(), { title: name, kind: thread.provider.kind, bounds: () => (rowRef.current ? renderer?.getElementBounds?.(rowRef.current.id) : null) ?? null })}
          onMouseMove={trackThreadDrag}
          onMouseUp={finishSplitDrag}
          onAuxClick={menu.onAuxClick}
          onClick={() => { if (!consumeThreadDrag(thread.id) && !renaming) openThread(thread.id, remote.machineId) }}
          style={{
            ...ROW, overflow: 'hidden', userSelect: 'none',
            ...(slim ? {} : { flexDirection: 'column', alignItems: 'stretch', justifyContent: 'center', gap: 2, height: placed ? LIST_ROW : LIST_ROW_SHORT }),
            ...(selected ? { backgroundColor: accentActive(t) } : reveal ? { backgroundColor: accent(t) } : {}),
            ...(remote.offline ? { opacity: 0.5 } : {}),
            ...pressRow(t, selected ? accentActive(t) : accent(t)),
          }}
        >
          {slim ? <>{tile}{heading}{hasDraft && <DraftMarker />}{end}</> : <>
            <div style={{ ...line, height: 16 }}>
              {tile}
              {thread.pinned && <Icon source={N.pinFilled} size={11} color={t.textTertiary} />}
              <Label color={t.textTertiary} size={12} lineHeight={16} truncate style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>{project?.name ?? (isFreeChatProject(thread.project_id) ? 'No project' : '')}</Label>
              {end}
            </div>
            <div style={{ ...line, height: 20 }}>{heading}{hasDraft && !renaming && <DraftMarker />}{!placed && <Facts thread={thread} pull={pull} agents={agents} />}</div>
            {placed && <div style={{ ...line, height: 16 }}><PlaceText thread={remote} testId={thread.sandbox ? `sandbox-${thread.id}` : `machine-${thread.id}`} /><Facts thread={thread} pull={pull} agents={agents} /></div>}
          </>}
        </div>
        <div style={{ position: 'absolute', top: slim ? 0 : 1, height: 30, right: 6, display: 'flex', alignItems: 'center' }}>
          <Reveal show={reveal}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <SidebarIconButton icon={thread.pinned ? N.pinFilled : N.pin} size="sm" glyph={15} label={thread.pinned ? 'Unpin' : 'Pin'} testId={`pin-${thread.id}`}
                onClick={() => void updateThread(thread.id, { pinned: !thread.pinned }).catch((e) => toastProblem(e, { action: thread.pinned ? 'unpin the thread' : 'pin the thread', projectId: thread.project_id }))} />
              <SidebarIconButton icon={N.archive} size="sm" glyph={15} label="Archive" testId={`archive-${thread.id}`}
                onClick={() => void archiveThread(thread.id).catch((e) => toastProblem(e, { action: 'archive the thread', projectId: thread.project_id }))} />
            </div>
          </Reveal>
        </div>
      </div>
      {menu.at && <ThreadMenu thread={thread} at={menu.at} onClose={menu.close} onRename={() => { setTitle(thread.title); setRenaming(true) }}>
        {/* What the project's folder offers in the other sidebar. */}
        {project && <>
          <MenuItem id="new-in-project" icon={N.newThread} label={`New thread in ${project.name}`} onSelect={() => newThread(project.id)} />
          <MenuItem id="project-archived" icon={N.archive} label={`Archived in ${project.name}`} onSelect={() => setNav({ archived: { projectId: project.id } })} />
          <MenuSeparator />
        </>}
      </ThreadMenu>}
    </div>
  )
})

/** Working or Older at the foot of the list: how many, and a chevron that opens them. */
export const ShelfRow = memo(function ShelfRow({ id, title, count, open, onToggle }: { id: string; title: string; count: number; open: boolean; onToggle: (id: string) => void }) {
  const t = useTheme()
  return (
    <div style={INSET}>
      <div testId={`shelf-${id}`} role="button" aria-expanded={open} onClick={() => onToggle(id)} style={{ ...ROW, hover: { backgroundColor: accent(t) }, ...pressRow(t, accent(t)) }}>
        <Label color={t.textSecondary} size={13} style={{ flexGrow: 1 }}>{title}</Label>
        <Label color={t.textTertiary} size={12} lineHeight={16}>{String(count)}</Label>
        <Chevron open={open} size={12} color={t.textTertiary} />
      </div>
    </div>
  )
})
