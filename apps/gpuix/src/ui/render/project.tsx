// Project components: the agent names a file, diff, commit, pull request, task, note, thread or terminal and the client
// fills it in from the daemon, so it is never stale and costs the agent a reference, not the content. Each is a compact
// row (a `File` and a `Diff` add an excerpt) that opens the full view with the app's own openers (`host.ts`).
//
// Reads go through the block's thread (`threads.files.read`, `threads.diff`, `tasks.items.get`, `notes.get`,
// `terminals.list`, `github.pr.detail`) and are kept in one small cache per reference, so a row scrolled back in, or the
// next streaming version of the block, draws at once.
import { memo, useEffect, useState, type ReactNode } from 'react'
import type { UiElement } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import type { Diff as DiffResult, FilesReadResult, Note as NoteRecord, PrDetailResult, TaskItem, TerminalInfo } from '../../../../../packages/kybern-client/src/types.ts'
import { asError } from '../../../../../packages/kybern-client/src/problem.ts'
import { IconButton } from '../../kit/IconButton.tsx'
import { N } from '../../nav/glyphs.ts'
import { problemSentence } from '../../problems/sentence.ts'
import { prCall } from '../../pulls/client.ts'
import { requireThreadClient, useApp, usePaneAccess } from '../../state.ts'
import { FONT_MONO } from '../../theme.ts'
import { DiffChunk } from '../../transcript/DiffChunk.tsx'
import { T } from '../../transcript/glyphs.ts'
import { CodeChunk } from '../../transcript/markdown.tsx'
import { writeClipboardText } from '../../platform/os.ts'
import { ink, Label, useTheme } from '../../ui.tsx'
import { openTabFromPane } from '../../tabs/open.ts'
import { openUiTarget, threadProject } from '../host.ts'
import { useUi } from './context.tsx'
import { TABULAR } from './data.tsx'
import { num, str } from './props.ts'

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
    Promise.resolve().then(read).then(value => ({ value }), e => ({ error: asError(e) })).then(next => { remember(key, next); if (live) setEntry(next) })
    return () => { live = false }
  }, [key])
  return { ...(entry ?? {}), loading: !!key && !entry }
}

/** The shared row: a glyph, a title, one line of detail and the open affordance. */
function ProjectRow({ testId, icon, title, mono = false, detail, trailing, onOpen, children, failed }: {
  testId: string; icon: string; title: string; mono?: boolean; detail?: string; trailing?: ReactNode; onOpen?: () => void; children?: ReactNode; failed?: string
}) {
  const t = useTheme()
  return <div testId={testId} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, borderRadius: 10, borderWidth: 1, borderColor: t.cardEdge, overflow: 'hidden' }}>
    <div role={onOpen ? 'button' : undefined} tabIndex={onOpen ? 0 : undefined} onClick={onOpen} onKeyDown={onOpen ? e => { if (e.key === 'enter' || e.key === 'space') onOpen() } : undefined}
      style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 40, paddingLeft: 12, paddingRight: 8, paddingTop: 6, paddingBottom: 6,
        ...(onOpen ? { cursor: 'pointer', hover: { backgroundColor: ink(t, 0.035) }, focusVisible: { outlineWidth: 2, outlineColor: t.link, outlineOffset: -2 } } : {}) }}>
      <svg source={icon} style={{ width: 16, height: 16, flexShrink: 0, color: t.textSecondary }} />
      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
        <Label color={t.text} size={mono ? 12.5 : 13} weight={500} font={mono ? FONT_MONO : undefined} truncate>{title}</Label>
        {(failed || detail) && <Label color={failed ? t.textTertiary : t.textSecondary} size={12} lineHeight={17} truncate>{failed ?? detail!}</Label>}
      </div>
      {trailing}
      {onOpen && <svg source={N.chevronRight} style={{ width: 14, height: 14, flexShrink: 0, color: t.textTertiary }} />}
    </div>
    {children}
  </div>
}

function useOpen() {
  const pane = usePaneAccess()
  const { threadId, interactive } = useUi()
  return { threadId, pane, open: (target: Parameters<typeof openUiTarget>[2]) => { if (interactive) openUiTarget(pane.id, threadId, target) } }
}
/** The thread's client, or the offline error that names its machine. */
const client = (threadId: string | null) => requireThreadClient(threadId)
const failure = (error: Error | undefined, action: string) => (error ? problemSentence(error, { action }) : undefined)

const EXCERPT_LINES = 14
const extension = (path: string) => /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase()

export const File = memo(function File({ node }: { node: UiElement }) {
  const { threadId, open } = useOpen()
  const path = str(node.props, 'path', '')
  const line = num(node.props, 'line'), endLine = num(node.props, 'endLine') ?? num(node.props, 'end')
  const read = useRead<FilesReadResult>(path && threadId ? `file:${threadId}:${path}` : null, () => client(threadId).call('threads.files.read', { thread_id: threadId!, path, max_bytes: 256 * 1024 }))
  const lines = read.value && !read.value.binary ? read.value.content.split('\n') : null
  const from = Math.max(1, line ?? 1), to = Math.min(lines?.length ?? 0, endLine ?? (line ? from + EXCERPT_LINES - 1 : EXCERPT_LINES))
  const excerpt = lines ? lines.slice(from - 1, Math.max(from, to)).join('\n') : null
  const where = line ? (endLine && endLine > line ? `Lines ${line}–${endLine}` : `Line ${line}`) : undefined
  const language = extension(path)
  return <ProjectRow testId={`ui-${node.id}`} icon={N.file} title={path || 'File'} mono detail={where} onOpen={path ? () => open({ kind: 'file', path, ...(line ? { line } : {}) }) : undefined}
    failed={failure(read.error, 'read the file') ?? (read.value?.binary ? 'A binary file: open it to see it' : undefined)}>
    {excerpt !== null && excerpt.trim() && <CodeChunk text={excerpt} {...(language ? { language } : {})} wrap={false} first last />}
  </ProjectRow>
})

const DIFF_LINES = 40
export const Diff = memo(function Diff({ node }: { node: UiElement }) {
  const t = useTheme()
  const { threadId, open } = useOpen()
  const path = str(node.props, 'path')
  const read = useRead<DiffResult>(threadId ? `diff:${threadId}:${path ?? '*'}` : null, () => client(threadId).call('threads.diff', { thread_id: threadId!, include_patch: !!path, ...(path ? { path } : {}) }))
  const files = read.value?.files ?? []
  const add = files.reduce((n, f) => n + f.additions, 0), del = files.reduce((n, f) => n + f.deletions, 0)
  const patch = path && read.value?.patch ? read.value.patch.split('\n').filter(l => !/^(diff --git|index |--- |\+\+\+ )/.test(l)).slice(0, DIFF_LINES).join('\n') : ''
  const title = path ?? (read.value ? `${files.length} ${files.length === 1 ? 'file' : 'files'} changed` : 'Changes')
  return <ProjectRow testId={`ui-${node.id}`} icon={T.changes} title={title} mono={!!path} onOpen={() => open({ kind: 'diff', ...(path ? { path } : {}) })}
    failed={failure(read.error, 'read the changes')}
    trailing={read.value && (add || del) ? <DiffStat add={add} del={del} /> : undefined}>
    {patch && <DiffChunk text={patch} wrap={true} first last />}
    {!path && files.length > 0 && <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: 38, paddingRight: 12, paddingBottom: 8, gap: 2 }}>
      {files.slice(0, 6).map(f => <div key={f.path} style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Label color={t.textSecondary} size={12} font={FONT_MONO} truncate style={{ flexGrow: 1 }}>{f.path}</Label>
        <DiffStat add={f.additions} del={f.deletions} />
      </div>)}
      {files.length > 6 && <Label color={t.textTertiary} size={12}>{`${files.length - 6} more`}</Label>}
    </div>}
  </ProjectRow>
})

function DiffStat({ add, del }: { add: number; del: number }) {
  const t = useTheme()
  return <div style={{ display: 'flex', flexDirection: 'row', gap: 6, flexShrink: 0 }}>
    <Label color={t.green} size={12} style={TABULAR}>{`+${add}`}</Label>
    <Label color={t.red} size={12} style={TABULAR}>{`−${del}`}</Label>
  </div>
}

/** No daemon read for one commit yet: the row names it and copies its id. */
export function Commit({ node }: { node: UiElement }) {
  const sha = str(node.props, 'sha', '')
  const message = str(node.props, 'message') ?? str(node.props, 'title')
  return <ProjectRow testId={`ui-${node.id}`} icon={N.branch} title={message ?? `Commit ${sha.slice(0, 7)}`} detail={message ? sha.slice(0, 7) : undefined}
    trailing={sha ? <IconButton testId={`ui-${node.id}-copy`} label="Copy commit id" icon={T.copy} size="sm" onClick={() => void writeClipboardText(sha).catch(() => {})} /> : undefined} />
}

export const Pr = memo(function Pr({ node }: { node: UiElement }) {
  const { threadId, pane, open } = useOpen()
  const number = num(node.props, 'number')
  const projectId = threadProject(pane.id, threadId)
  const read = useRead<PrDetailResult>(number && projectId ? `pr:${projectId}:${number}` : null, () => prCall(projectId!, 'github.pr.detail', { project_id: projectId!, number: number! }))
  const pr = read.value?.pull_request
  const state = pr ? (pr.is_draft ? 'Draft' : pr.state.toLowerCase() === 'merged' ? 'Merged' : pr.state.toLowerCase() === 'closed' ? 'Closed' : 'Open') : undefined
  return <ProjectRow testId={`ui-${node.id}`} icon={N.pullRequest} title={pr?.title ?? str(node.props, 'title') ?? `Pull request #${number ?? ''}`}
    detail={pr ? `#${pr.number} · ${state} · ${pr.head}` : number ? `#${number}` : undefined} failed={failure(read.error, 'read the pull request')}
    onOpen={number ? () => open({ kind: 'pr', number }) : undefined} />
})

export const Task = memo(function Task({ node }: { node: UiElement }) {
  const { threadId, open } = useOpen()
  const id = str(node.props, 'id', '')
  const read = useRead<{ task?: TaskItem | null }>(id && threadId ? `task:${id}` : null, () => client(threadId).call('tasks.items.get', /^[A-Z]+-\d+$/.test(id) ? { key: id } : { id }))
  const task = read.value?.task
  return <ProjectRow testId={`ui-${node.id}`} icon={N.tasks} title={task?.title ?? str(node.props, 'title') ?? id} detail={task ? `${task.key} · ${statusWord(task.status)}` : undefined}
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

export const Terminal = memo(function Terminal({ node }: { node: UiElement }) {
  const t = useTheme()
  const { threadId } = useOpen()
  const pane = usePaneAccess()
  const { interactive } = useUi()
  const id = str(node.props, 'id', '')
  const read = useRead<{ terminals: TerminalInfo[] }>(id && threadId ? `terminals:${threadId}` : null, () => client(threadId).call('terminals.list', { thread_id: threadId! }))
  const info = read.value?.terminals.find(term => term.id === id)
  const status = info ? (info.alive ? 'Running' : info.exit_code ? `Exited with ${info.exit_code}` : 'Finished') : undefined
  return <ProjectRow testId={`ui-${node.id}`} icon={T.terminal} title={info?.title || str(node.props, 'title') || 'Terminal'} detail={status}
    failed={failure(read.error, 'read the terminal')}
    trailing={info?.alive ? <div style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: t.green, flexShrink: 0 }} /> : undefined}
    onOpen={id ? () => { if (interactive) openTabFromPane(pane.id, { kind: 'terminal', id }) } : undefined} />
})
