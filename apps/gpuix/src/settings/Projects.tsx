// Settings → Projects (#297): what happens when a project's threads are done, and its worktrees' disk use with
// "Clean build output". Sizes load row by row after the list, so a large worktree never holds up the page.
import { useEffect, useState, useSyncExternalStore } from 'react'
import { DEFAULT_BUILD_OUTPUT_FOLDERS, type CleanupWorktree, type CleanupWorktreeCleanResult, type CleanupWorktreeUsage, type ThreadCleanupSettings } from '../../../../packages/kybern-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { Switch } from '../kit/Switch.tsx'
import { toastProblem } from '../problems/toast.ts'
import { getClient, useApp } from '../state.ts'
import { useTheme } from '../ui.tsx'
import { Row, Section, Select } from './controls.tsx'
import { formatBytes } from './Storage.tsx'
import { ProjectSandboxes } from './ProjectSandboxes.tsx'
import { useResource } from './resource.ts'
import { ProjectTools } from '../mcp/Scope.tsx'
import { latestSettings, updateSettings, useSettings } from './store.ts'
import { RowDetail, RowValue } from './type.tsx'

const TABULAR = { fontVariantNumeric: 'tabular-nums' } as never

/** The folder list as people type it: names separated by commas or spaces. */
export function parseFolders(text: string): string[] {
  const names = text.split(/[\s,]+/).map((name) => name.trim()).filter((name) => name && name !== '.' && name !== '..' && name !== '.git' && !/[\\/]/.test(name))
  return [...new Set(names)]
}

function folderText(cleanup: ThreadCleanupSettings): string {
  return (cleanup.build_output_folders?.length ? cleanup.build_output_folders : DEFAULT_BUILD_OUTPUT_FOLDERS).join(', ')
}

let chosen = ''
const listeners = new Set<() => void>()
/** The project the page is about: the one last chosen here, else the first. */
function useChosenProject() {
  const projects = useApp((s) => s.projects)
  const id = useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }, () => chosen)
  return projects.find((p) => p.id === id) ?? projects[0]
}

/** Beside the page's title: everything below is this project's. */
export function ProjectsHeaderAction() {
  const projects = useApp((s) => s.projects)
  const project = useChosenProject()
  if (!project || projects.length < 2) return null
  return <Select label="Project" testId="projects-select" value={project.id} onChange={(id) => { chosen = id; for (const listener of listeners) listener() }} options={projects.map((p) => ({ value: p.id, label: p.name }))} />
}

export function Projects() {
  const { settings } = useSettings()
  const project = useChosenProject()
  if (!settings) return null
  if (!project) return <Section><Row title="No projects yet" description="Add a project from the sidebar, then choose what happens when its threads are done." /></Section>
  const cleanup = settings.thread_cleanup?.[project.id] ?? {}
  const change = (patch: Partial<ThreadCleanupSettings>) => {
    const current = latestSettings()?.thread_cleanup ?? {}
    void updateSettings({ thread_cleanup: { ...current, [project.id]: { ...current[project.id], ...patch } } })
  }
  return <>
    <Section title="Finished threads">
      <Row title="Stop what finished threads left running" description="Such as dev servers.">
        <Switch aria-label="Stop what finished threads left running" testId="projects-stop-on-settle" checked={!!cleanup.stop_on_settle} onCheckedChange={(stop_on_settle) => change({ stop_on_settle })} />
      </Row>
      <Row title="Clean build output when archiving" description="Source, tracked files and files in use stay.">
        <Switch aria-label="Clean build output when archiving" testId="projects-clean-on-archive" checked={!!cleanup.clean_on_archive} onCheckedChange={(clean_on_archive) => change({ clean_on_archive })} />
      </Row>
      {(cleanup.clean_on_archive || !!cleanup.build_output_folders?.length) && <FolderRow key={project.id} cleanup={cleanup} onSave={(names) => change({ build_output_folders: names.join(',') === DEFAULT_BUILD_OUTPUT_FOLDERS.join(',') ? [] : names })} />}
    </Section>
    <ProjectTools key={`tools:${project.id}`} projectId={project.id} />
    <ProjectSandboxes key={`sandboxes:${project.id}`} projectId={project.id} />
    <Worktrees key={project.id} projectId={project.id} />
  </>
}

function FolderRow({ cleanup, onSave }: { cleanup: ThreadCleanupSettings; onSave: (names: string[]) => void }) {
  const [draft, setDraft] = useState(folderText(cleanup))
  const save = () => {
    const names = parseFolders(draft)
    if (names.length === 0) { setDraft(folderText(cleanup)); return }
    setDraft(names.join(', '))
    if (names.join(', ') !== folderText(cleanup)) onSave(names)
  }
  const t = useTheme()
  // The list is long, so the field takes the row's full width under its description.
  return <Row title="Build output folders" description={<div style={{ display: 'flex', flexDirection: 'column', gap: 10, width: '100%', minWidth: 0 }}>
    <RowDetail>Only folders git ignores are removed.</RowDetail>
    <TextField label="Build output folders" testId="projects-folders" width="100%" value={draft} onChange={setDraft} onBlur={save} onSubmit={save} />
  </div>} />
}

function Worktrees({ projectId }: { projectId: string }) {
  const list = useResource('cleanup.worktrees', { project_id: projectId })
  const worktrees = list.data?.worktrees ?? []
  if (list.error) return <Section title="Worktrees"><Row title="Kybern couldn’t list this project’s worktrees" description="Reopen this page to try again." /></Section>
  if (worktrees.length === 0) return null
  return <Section title="Worktrees">{worktrees.map((worktree) => <WorktreeRow key={worktree.path} worktree={worktree} />)}</Section>
}

/** The last path component, for a worktree with no thread. */
const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path

function WorktreeRow({ worktree }: { worktree: CleanupWorktree }) {
  const t = useTheme()
  const [usage, setUsage] = useState<CleanupWorktreeUsage | null>(null)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<CleanupWorktreeCleanResult | null>(null)
  useEffect(() => {
    let live = true
    void getClient()?.call('cleanup.worktree.usage', { path: worktree.path }).then((next) => { if (live) setUsage(next) }, () => { if (live) setFailed(true) })
    return () => { live = false }
  }, [worktree.path])
  const clean = async () => {
    const client = getClient()
    if (!client) return
    setBusy(true)
    try {
      const next = await client.call('cleanup.worktree.clean', { path: worktree.path })
      setResult(next); setUsage(next.usage)
    } catch (e) {
      toastProblem(e, { action: 'clean the build output' })
    } finally { setBusy(false) }
  }
  const title = worktree.thread_title ?? folderName(worktree.path)
  const settled = worktree.settled === 'archived' ? 'Archived' : worktree.settled === 'idle' ? 'Done' : null
  const branch = [worktree.branch ?? 'Detached', settled].filter(Boolean).join(' · ')
  const skipped = result?.skipped ?? []
  const keptLines = skipped.slice(0, 3).map((skip) => `Kept ${skip.path}: ${skipWhy(skip)}.`)
  if (skipped.length > 3) keptLines.push(`Kept ${skipped.length - 3} more folders.`)
  const freedLine = result ? (result.freed_bytes > 0 ? `Freed ${formatBytes(result.freed_bytes)}.` : result.removed.length ? 'Removed, but the disk gained no space: other links still hold the files.' : 'Nothing to remove.') : null
  return <Row title={title} description={<div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, width: '100%' }}>
    <RowDetail truncate>{branch}</RowDetail>
    {freedLine && <RowDetail color={t.textSecondary} style={TABULAR}>{freedLine}</RowDetail>}
    {keptLines.map((line) => <RowDetail key={line} truncate>{line}</RowDetail>)}
    {result?.snapshots_may_hold && result.freed_bytes > 0 && <RowDetail>Time Machine snapshots can hold some of it until they expire.</RowDetail>}
  </div>}>
    <div testId={`worktree-usage-${folderName(worktree.path)}`} style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 2 }}>
      <RowValue style={TABULAR}>{usage ? formatBytes(usage.total_bytes) : failed ? 'Size unknown' : 'Measuring…'}</RowValue>
      {usage && usage.build_output_bytes > 0 && <RowDetail style={TABULAR}>{`${formatBytes(usage.build_output_bytes)} build output`}</RowDetail>}
    </div>
    <Button size="sm" testId={`worktree-clean-${folderName(worktree.path)}`} busy={busy} disabled={!usage || usage.build_output_bytes === 0} onClick={() => void clean()}>Clean build output</Button>
  </Row>
}

/** Why a folder stayed, to follow "Kept <folder>: ". */
export function skipWhy(skip: { reason: string; detail?: string }): string {
  switch (skip.reason) {
    case 'in_use': return `in use by ${skip.detail ?? 'a running process'}`
    case 'tracked': return 'git tracks files in it'
    case 'not_ignored': return 'git doesn’t ignore it'
    case 'unchecked': return 'Kybern couldn’t check which files are open'
    default: return 'removing it failed'
  }
}
