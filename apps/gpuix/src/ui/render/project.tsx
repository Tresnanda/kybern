// Project components: the agent names a file, diff, commit, pull request, task, note, thread or terminal and the client
// fills it in from the daemon, so it is never stale and costs the agent a reference, not the content. Each is a compact
// row (a `File` and a `Diff` add an excerpt) that opens the full view with the app's own openers (`host.ts`).
//
// Reads go through the block's thread, on the machine that holds it (`threads.files.read`, `threads.diff`,
// `threads.compare`, `threads.commit`, `tasks.items.get`, `notes.get`, `terminals.tail`, `github.pr.detail`) and are kept
// in one small cache per reference, so a row scrolled back in, or the next streaming version of the block, draws at once.
// A terminal's tail is the one reference whose content keeps changing (`terminalTail.ts`).
import { memo, useEffect, useState, type ReactNode } from 'react'
import type { UiElement } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import type { Diff as DiffResult, FileChange, FilesReadResult, Note as NoteRecord, PrDetailResult, TaskItem, ThreadsCommitResult, ThreadsCompareResult } from '../../../../../packages/kybern-client/src/types.ts'
import { asError } from '../../../../../packages/kybern-client/src/problem.ts'
import { N } from '../../nav/glyphs.ts'
import { problemSentence } from '../../problems/sentence.ts'
import { prCall } from '../../pulls/client.ts'
import { requireThreadClient, useApp, usePaneAccess } from '../../state.ts'
import { FONT_MONO } from '../../theme.ts'
import { DiffChunk } from '../../transcript/DiffChunk.tsx'
import { CopyAction } from '../../transcript/bubble.tsx'
import { T } from '../../transcript/glyphs.ts'
import { useRowOnScreen } from '../../transcript/Window.tsx'
import { relativeTime } from '../../shared/lib/format.ts'
import { Label, useTheme } from '../../ui.tsx'
import { openTabFromPane } from '../../tabs/open.ts'
import { useLoopRunning } from '../../native/loop-visibility.ts'
import { openUiTarget, threadProject } from '../host.ts'
import { useTerminalTail } from '../terminalTail.ts'
import { useUi } from './context.tsx'
import { Flow } from './flow.tsx'
import { Remark, useRowSlot } from './groups.tsx'
import { num, str } from './props.ts'
import { hairline, rowCorners, SURFACE, useRowStates, WELL_RADIUS } from './surface.tsx'
import { CodeText } from './text.tsx'
import { textColor } from './tones.ts'
import { Available, useAvailable } from './width.tsx'

type Entry<T> = { value?: T; error?: Error }
const cache = new Map<string, Entry<unknown>>()
const KEPT = 64
function remember(key: string, entry: Entry<unknown>) {
  cache.delete(key); cache.set(key, entry)
  while (cache.size > KEPT) cache.delete(cache.keys().next().value!)
}

/** One read per reference while mounted; `null` key reads nothing (the gallery, a missing prop). */
function useRead<T>(key: string | null, read: () => Promise<T>): Entry<T> & { loading: boolean } {
  const [entry, setEntry] = useState<Entry<T> | undefined>(() => (key ? cache.get(key) as Entry<T> | undefined : undefined))
  useEffect(() => {
    if (!key) return
    const known = cache.get(key) as Entry<T> | undefined
    if (known?.value !== undefined) { setEntry(known); return }
    let live = true
    // A read that throws at once (the machine is offline) is a failed read like any other, never a render error.
    Promise.resolve().then(read).then(value => ({ value }), e => ({ error: asError(e) })).then(next => {
      remember(key, next); if (live) setEntry(next)
    })
    return () => { live = false }
  }, [key])
  return { ...(entry ?? {}), loading: !!key && !entry }
}

/**
 * The shared row: a glyph, a title, one line of detail, what it measures, and the open affordance. The list it stands in owns
 * the surface (`ProjectRows`). `detail: ''` keeps the line's place while the reference is read, so the row never grows.
 * `action` is a control of its own: beside the part that opens, not inside it, because a click has no way to stop at it.
 */
function ProjectRow({ testId, icon, title, mono = false, detail, trailing, action, onOpen, children, failed }: {
  testId: string; icon: string; title: string; mono?: boolean; detail?: string; trailing?: ReactNode; action?: ReactNode; onOpen?: () => void; children?: ReactNode; failed?: string
}) {
  const t = useTheme()
  const { note, flat, first, last } = useRowSlot()
  const width = useAvailable()
  const { focusVisible, active, ...hover } = useRowStates(!!onOpen)
  const under = failed ?? detail
  const noted = !!note?.some(n => n.kind !== 'text' || n.text.trim())
  const padX = flat ? 0 : SURFACE.padX
  const corners = flat ? { borderRadius: 8 } : rowCorners(first, last && !children && !noted)
  return <div testId={testId} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
    <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'stretch', flexGrow: children || noted ? 0 : 1, minHeight: under === undefined ? 44 : 54, ...corners, ...hover, ...(action ? {} : { active }) }}>
      <div testId={`${testId}-open`} role={onOpen ? 'button' : undefined} aria-label={onOpen ? title : undefined} tabIndex={onOpen ? 0 : undefined} onClick={onOpen} onKeyDown={onOpen ? e => { if (e.key === 'enter' || e.key === 'space') onOpen() } : undefined}
        style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 10, flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0, paddingLeft: padX, paddingRight: action ? 10 : Math.max(0, padX - 2), paddingTop: 7, paddingBottom: noted ? 4 : 7, ...corners, focusVisible }}>
        <svg source={icon} style={{ width: 16, height: 16, flexShrink: 0, color: t.textSecondary }} />
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }}>
          <Label color={t.text} size={mono ? 12.5 : 14} lineHeight={20} weight={500} font={mono ? FONT_MONO : undefined} style={ELLIPSIS[mono ? 'start' : 'end']}>{title}</Label>
          {under !== undefined && <Label color={t.textSecondary} size={12} lineHeight={17} truncate>{under || ' '}</Label>}
        </div>
        {trailing}
        {onOpen && !action && <Chevron />}
      </div>
      {action && <div style={{ display: 'flex', alignItems: 'center', flexShrink: 0, ...(onOpen ? {} : { paddingRight: Math.max(0, padX - 2) }) }}>{action}</div>}
      {action && onOpen && <div onClick={onOpen} style={{ display: 'flex', alignItems: 'center', flexShrink: 0, paddingLeft: 10, paddingRight: Math.max(0, padX - 2) }}><Chevron /></div>}
    </div>
    {noted && <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, paddingLeft: padX + 26, paddingRight: SURFACE.padX, paddingBottom: 12 }}><Available width={width - padX - 26 - SURFACE.padX}><Remark><Flow nodes={note!} /></Remark></Available></div>}
    {children}
  </div>
}
function Chevron() {
  const t = useTheme()
  return <svg source={N.chevronRight} style={{ width: 14, height: 14, flexShrink: 0, color: t.textTertiary }} />
}
/** A path is known by its end, a sentence by its start: each is cut where it says least. */
const ELLIPSIS = {
  start: { whiteSpace: 'nowrap', textOverflow: 'ellipsis-start', overflow: 'hidden', minWidth: 0, flexShrink: 1 },
  end: { whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden', minWidth: 0, flexShrink: 1 },
} as const

/** Code under a row: the list's own width, set off by a hairline, on the code surface. */
function Well({ children }: { children: ReactNode }) {
  const t = useTheme()
  const { flat } = useRowSlot()
  return <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, backgroundColor: t.codeSurface, ...(flat ? { borderRadius: WELL_RADIUS, overflow: 'hidden', marginTop: 4, marginBottom: 6 } : { borderTopWidth: 1, borderColor: hairline(t) }) }}>{children}</div>
}

function useOpen() {
  const pane = usePaneAccess()
  const { threadId, interactive } = useUi()
  return { threadId, pane, open: (target: Parameters<typeof openUiTarget>[2]) => { if (interactive) openUiTarget(pane.id, threadId, target) } }
}
/** The thread's client, or the offline error that names its machine. */
const client = (threadId: string | null) => requireThreadClient(threadId)
const failure = (error: Error | undefined, action: string) => (error ? problemSentence(error, { action }) : undefined)

/** Lines of a file under its row, alone and as one of several. */
const EXCERPT_LINES = 14, COMPACT_LINES = 5
const extension = (path: string) => /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase()

export const File = memo(function File({ node }: { node: UiElement }) {
  const { threadId, open } = useOpen()
  const { compact } = useRowSlot()
  const path = str(node.props, 'path', '')
  const line = num(node.props, 'line'), endLine = num(node.props, 'endLine') ?? num(node.props, 'end')
  const read = useRead<FilesReadResult>(path && threadId ? `file:${threadId}:${path}` : null, () => client(threadId).call('threads.files.read', { thread_id: threadId!, path, max_bytes: 256 * 1024 }))
  const lines = read.value && !read.value.binary ? read.value.content.split('\n') : null
  const most = compact ? COMPACT_LINES : EXCERPT_LINES
  const from = Math.max(1, line ?? 1), to = Math.min(lines?.length ?? 0, compact ? from + most - 1 : Infinity, endLine ?? (line ? from + most - 1 : most))
  const excerpt = lines ? lines.slice(from - 1, Math.max(from, to)).join('\n') : null
  const where = line ? (endLine && endLine > line ? `Lines ${line}–${endLine}` : `Line ${line}`) : undefined
  const language = extension(path)
  return <ProjectRow testId={`ui-${node.id}`} icon={N.file} title={path || 'File'} mono detail={where} onOpen={path ? () => open({ kind: 'file', path, ...(line ? { line } : {}) }) : undefined}
    failed={failure(read.error, 'read the file') ?? (read.value?.binary ? 'A binary file: open it to see it' : undefined)}>
    {excerpt !== null && excerpt.trim() && <Well><CodeText text={excerpt} {...(language ? { language } : {})} wrap={false} style={{ paddingLeft: SURFACE.padX, paddingRight: SURFACE.padX, paddingTop: 8, paddingBottom: 8 }} /></Well>}
  </ProjectRow>
})

/** What a table cell calls a file: its path, and the line when it names one. */
export const fileLabel = (node: UiElement) => { const line = num(node.props, 'line'); return `${str(node.props, 'path', '')}${line ? `:${line}` : ''}` }
/** A `File` in a table cell: a link among words, not a row with an excerpt. It reads nothing until it is opened. */
export const FileLink = memo(function FileLink({ node }: { node: UiElement }) {
  const t = useTheme()
  const { open } = useOpen()
  const { focusVisible } = useRowStates(true)
  const path = str(node.props, 'path', ''), line = num(node.props, 'line')
  const go = () => open({ kind: 'file', path, ...(line ? { line } : {}) })
  if (!path) return null
  return <div testId={`ui-${node.id}`} role="link" aria-label={fileLabel(node)} tabIndex={0} onClick={go} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') go() }}
    style={{ display: 'flex', minWidth: 0, borderRadius: 4, cursor: 'pointer', focusVisible }}>
    <Label color={textColor(t, 'accent')} size={13} lineHeight={19} style={ELLIPSIS.start}>{fileLabel(node)}</Label>
  </div>
})

const DIFF_LINES = 40
/** Patch lines without the file headers, cut to the row's excerpt. A `@@` line parts two hunks; before the first it says nothing. */
const excerptOf = (patch: string) => patch.split('\n').filter(l => !/^(diff --git|index |--- |\+\+\+ )/.test(l)).filter((l, i) => i > 0 || !l.startsWith('@@')).slice(0, DIFF_LINES).join('\n')
const short = (sha: string) => sha.slice(0, 7)

/** The thread's worktree diff (every file, or one `path` with its patch), or with `base` the commits `base..head`. */
export const Diff = memo(function Diff({ node }: { node: UiElement }) {
  const base = str(node.props, 'base')
  return base ? <CommitRange node={node} base={base} /> : <WorktreeDiff node={node} />
})

const WorktreeDiff = memo(function WorktreeDiff({ node }: { node: UiElement }) {
  const { threadId, open } = useOpen()
  const path = str(node.props, 'path')
  const read = useRead<DiffResult>(threadId ? `diff:${threadId}:${path ?? '*'}` : null, () => client(threadId).call('threads.diff', { thread_id: threadId!, include_patch: !!path, ...(path ? { path } : {}) }))
  const files = read.value?.files ?? []
  const add = files.reduce((n, f) => n + f.additions, 0), del = files.reduce((n, f) => n + f.deletions, 0)
  const patch = path && read.value?.patch ? excerptOf(read.value.patch) : ''
  const title = path ?? (read.value ? filesChanged(files.length) : 'Changes')
  return <ProjectRow testId={`ui-${node.id}`} icon={T.changes} title={title} mono={!!path} onOpen={() => open({ kind: 'diff', ...(path ? { path } : {}) })}
    failed={failure(read.error, 'read the changes')}
    trailing={read.value && (add || del) ? <DiffStat add={add} del={del} /> : undefined}>
    {patch && <Well><DiffChunk text={patch} wrap bare first last={false} /><div style={{ height: 8 }} /></Well>}
    {!path && <FileList files={files} total={files.length} />}
  </ProjectRow>
})

/** `base..head` (head: the thread's HEAD): the same row as the worktree diff, named by the two commits. */
const CommitRange = memo(function CommitRange({ node, base }: { node: UiElement; base: string }) {
  const { threadId, open } = useOpen()
  const path = str(node.props, 'path'), head = str(node.props, 'head')
  const read = useRead<ThreadsCompareResult>(threadId ? `compare:${threadId}:${base}..${head ?? 'HEAD'}:${path ?? '*'}` : null,
    () => client(threadId).call('threads.compare', { thread_id: threadId!, base, ...(head ? { head } : {}), ...(path ? { path } : {}) }))
  const range = read.value
  const span = range ? `${short(range.base)}..${short(range.head)}` : `${base}..${head ?? 'HEAD'}`
  const patch = path && range?.patch ? excerptOf(range.patch) : ''
  return <ProjectRow testId={`ui-${node.id}`} icon={T.changes} title={path ?? (range ? filesChanged(range.total_files) : 'Changes')} mono={!!path} detail={span}
    onOpen={() => open({ kind: 'diff', base: range?.base ?? base, head: range?.head ?? head ?? 'HEAD', ...(path ? { path } : {}) })}
    failed={failure(read.error, 'compare the commits')}
    trailing={range && (range.additions || range.deletions) ? <DiffStat add={range.additions} del={range.deletions} /> : undefined}>
    {patch && <Well><DiffChunk text={patch} wrap bare first last={false} /><div style={{ height: 8 }} /></Well>}
    {!path && range && <FileList files={range.files} total={range.total_files} />}
  </ProjectRow>
})

const filesChanged = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'file' : 'files'} changed`

/** The first six files with their counts, then how many more. */
function FileList({ files, total }: { files: readonly FileChange[]; total: number }) {
  const t = useTheme()
  const { flat } = useRowSlot()
  if (!files.length) return null
  return <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: 26 + (flat ? 0 : SURFACE.padX), paddingRight: flat ? 0 : SURFACE.padX, paddingBottom: 12, gap: 4 }}>
    {files.slice(0, 6).map(f => <div key={f.path} style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8 }}>
      <Label color={t.textSecondary} size={12} lineHeight={18} font={FONT_MONO} style={{ ...ELLIPSIS.start, flexGrow: 1, flexBasis: 0 }}>{f.path}</Label>
      <DiffStat add={f.additions} del={f.deletions} />
    </div>)}
    {total > 6 && <Label color={t.textSecondary} size={12} lineHeight={18}>{`${(total - 6).toLocaleString('en-US')} more`}</Label>}
  </div>
}

/** What changed, without the zero that says nothing. */
function DiffStat({ add, del }: { add: number; del: number }) {
  const t = useTheme()
  return <div style={{ display: 'flex', flexDirection: 'row', gap: 6, flexShrink: 0 }}>
    {(add > 0 || !del) && <Label color={textColor(t, 'success')} size={12} lineHeight={17} weight={500}>{`+${add.toLocaleString('en-US')}`}</Label>}
    {del > 0 && <Label color={textColor(t, 'danger')} size={12} lineHeight={17} weight={500}>{`−${del.toLocaleString('en-US')}`}</Label>}
  </div>
}

/** A commit: its subject, short sha, author, when, and what it changed; opens its diff. */
export const Commit = memo(function Commit({ node }: { node: UiElement }) {
  const { threadId, open } = useOpen()
  const sha = str(node.props, 'sha', '').trim()
  const read = useRead<ThreadsCommitResult>(sha && threadId ? `commit:${threadId}:${sha}` : null, () => client(threadId).call('threads.commit', { thread_id: threadId!, sha }))
  const commit = read.value
  const fallback = str(node.props, 'message') ?? str(node.props, 'title')
  const when = commit?.date ? relativeTime(commit.date) : ''
  // The title names the commit until its subject is known, so the detail never repeats the sha.
  const detail = commit
    ? [short(commit.sha), commit.author, when, filesWord(commit.files)].filter(Boolean).join(' · ')
    : fallback ? short(sha) : read.loading ? '' : undefined
  return <ProjectRow testId={`ui-${node.id}`} icon={N.branch} title={commit?.subject || fallback || `Commit ${short(sha)}`} detail={detail}
    failed={failure(read.error, 'read the commit')}
    onOpen={sha ? () => open({ kind: 'commit', sha: commit?.sha ?? sha }) : undefined}
    trailing={commit && (commit.additions || commit.deletions) ? <DiffStat add={commit.additions} del={commit.deletions} /> : null}
    action={sha ? <CopyAction testId={`ui-${node.id}-copy`} text={commit?.sha ?? sha} /> : undefined} />
})
const filesWord = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'file' : 'files'}`

export const Pr = memo(function Pr({ node }: { node: UiElement }) {
  const { threadId, pane, open } = useOpen()
  const number = num(node.props, 'number')
  const projectId = threadProject(pane.id, threadId)
  const read = useRead<PrDetailResult>(number && projectId ? `pr:${projectId}:${number}` : null, () => prCall(projectId!, 'github.pr.detail', { project_id: projectId!, number: number! }))
  const pr = read.value?.pull_request, named = str(node.props, 'title')
  const state = pr ? (pr.is_draft ? 'Draft' : pr.state.toLowerCase() === 'merged' ? 'Merged' : pr.state.toLowerCase() === 'closed' ? 'Closed' : 'Open') : undefined
  return <ProjectRow testId={`ui-${node.id}`} icon={N.pullRequest} title={pr?.title ?? named ?? `Pull request${number ? ` #${number}` : ''}`}
    detail={pr ? `#${pr.number} · ${state} · ${pr.head}` : named && number ? `#${number}` : read.loading ? '' : undefined} failed={failure(read.error, 'read the pull request')}
    onOpen={number ? () => open({ kind: 'pr', number }) : undefined} />
})

export const Task = memo(function Task({ node }: { node: UiElement }) {
  const { threadId, open } = useOpen()
  const id = str(node.props, 'id', '')
  const read = useRead<{ task?: TaskItem | null }>(id && threadId ? `task:${id}` : null, () => client(threadId).call('tasks.items.get', /^[A-Z]+-\d+$/.test(id) ? { key: id } : { id }))
  const task = read.value?.task
  return <ProjectRow testId={`ui-${node.id}`} icon={N.tasks} title={task?.title ?? str(node.props, 'title') ?? id} detail={task ? `${task.key} · ${statusWord(task.status)}` : read.loading ? '' : undefined}
    failed={failure(read.error, 'read the task')} onOpen={id ? () => open({ kind: 'task', id: task?.id ?? id }) : undefined} />
})
const statusWord = (status: string) => ({ inbox: 'Inbox', todo: 'To do', in_progress: 'In progress', review: 'In review', done: 'Done', canceled: 'Canceled', cancelled: 'Canceled' } as Record<string, string>)[status] ?? status

export const Note = memo(function Note({ node }: { node: UiElement }) {
  const { threadId, open } = useOpen()
  const id = str(node.props, 'id', '')
  const read = useRead<{ note?: NoteRecord | null }>(id && threadId ? `note:${id}` : null, () => client(threadId).call('notes.get', { id }))
  const note = read.value?.note
  return <ProjectRow testId={`ui-${node.id}`} icon={N.note} title={note?.title || str(node.props, 'title') || 'Note'} failed={failure(read.error, 'read the note')}
    onOpen={id ? () => open({ kind: 'note', id }) : undefined} />
})

export function Thread({ node }: { node: UiElement }) {
  const { open } = useOpen()
  const id = str(node.props, 'id', '')
  const thread = useApp(s => s.threads.find(t => t.id === id))
  return <ProjectRow testId={`ui-${node.id}`} icon={T.chatBubble} title={thread?.title || str(node.props, 'title') || 'Conversation'} detail={thread ? statusWord(thread.status) : undefined}
    onOpen={id ? () => open({ kind: 'thread', id }) : undefined} />
}

/** The terminal's last lines in mono (the block's `lines`, 20 by default), its title and state; opens the terminal. */
export const Terminal = memo(function Terminal({ node }: { node: UiElement }) {
  const t = useTheme()
  const { threadId } = useOpen()
  const pane = usePaneAccess()
  const { interactive } = useUi()
  const id = str(node.props, 'id', '')
  const lines = Math.round(num(node.props, 'lines') ?? 20)
  const loop = useLoopRunning(!!id)
  const onScreen = useRowOnScreen()
  const read = useTerminalTail(threadId, id, lines, loop.running && onScreen)
  const info = read.value?.terminal
  const status = info ? (info.alive ? 'Running' : info.exit_code ? `Exited with code ${info.exit_code}` : 'Finished') : undefined
  const tail = read.value?.lines ?? []
  return <div ref={loop.ref} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}><ProjectRow testId={`ui-${node.id}`} icon={T.terminal} title={info?.title || str(node.props, 'title') || 'Terminal'} detail={status ?? (id && threadId && !read.error ? '' : undefined)}
    failed={failure(read.error, 'read the terminal')}
    trailing={info?.alive ? <div style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: t.green, flexShrink: 0 }} /> : undefined}
    onOpen={id ? () => { if (interactive) openTabFromPane(pane.id, { kind: 'terminal', id }) } : undefined}>
    {/* One line per row, cut at the edge as a terminal does; a long line is the terminal's to show. */}
    {tail.some(line => line.trim()) && <Well><div testId={`ui-${node.id}-tail`} style={{ display: 'flex', flexDirection: 'column', paddingLeft: SURFACE.padX, paddingRight: SURFACE.padX, paddingTop: 8, paddingBottom: 10 }}>
      {tail.map((line, i) => <Label key={i} color={t.textSecondary} size={12} lineHeight={18} font={FONT_MONO} truncate>{line || ' '}</Label>)}
    </div></Well>}
  </ProjectRow></div>
})
