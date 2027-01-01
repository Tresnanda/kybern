import { threadFolder } from '../../../../packages/kybern-client/src/sandboxes.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { useNav } from '../nav/store.ts'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { motion } from '@gpuix/react'
import { GitCommitIcon, GithubIcon, Copy01Icon } from '@hugeicons/core-free-icons'
import type { Diff, GitStatus, Thread } from '../../../../packages/kybern-client/src/types.ts'
import type { ProblemView } from '../../../../packages/kybern-client/src/problems.ts'
import { Icon, glyph } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { Menu, MenuItem, MenuSeparator } from '../nav/overlay.tsx'
import { MENU, menuFill, MenuIcon, MenuLead, MenuLine, menuRow, MenuText, MenuTrail } from '../kit/menuRow.tsx'
import { Button } from '../kit/Button.tsx'
import { placeWords } from '../../../../packages/kybern-client/src/threadPlace.ts'
import { machineName, placeOf } from '../machines/ThreadMachine.tsx'
import { tildify } from '../groups/model.ts'
import { homedir } from 'node:os'
import { surfaceShadow } from '../composer/Menu.tsx'
import { frostBackdrop, frostFill, useGlass } from '../platform/glass.ts'
import { onOpenEvent, requireThreadClient, threadClient, useApp } from '../state.ts'
import type { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import { openTab } from '../tabs/open.ts'
import { chooseTab, setDock, type DockTab } from '../dock/store.ts'
import { openWeb } from '../dock/Diff.tsx'
import { load, save } from '../shell/persist.ts'
import { toast } from '../shell/toasts.tsx'
import { errorMessage } from '../../../../packages/kybern-client/src/problem.ts'
import { ProblemRow } from '../kit/Problem.tsx'
import { describe } from '../problems/describe.ts'
import { problemProps } from '../problems/props.ts'
import { toastProblem } from '../problems/toast.ts'
import { Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { MatrixLoader } from '../MatrixLoader.tsx'
import { copyText } from '../transcript/store.ts'
import { ENVIRONMENT_MOTION, useEnvironmentPanel, useEnvironmentDock, openEnvironmentPanel, closeEnvironmentPanel, finishEnvironmentClose } from './store.ts'
import { ThreadNote } from './ThreadNote.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { commitDetail, isGroupThread } from '../../../../packages/kybern-client/src/groups.ts'
import { GroupEnvironmentRows, groupDirty } from '../dock/GroupDiff.tsx'
import { osLabels } from '../platform/os.ts'
import { OpenIn } from './OpenIn.tsx'
import { ThreadAccount } from './Account.tsx'
import { ThreadAgents } from './Agents.tsx'
import { ProjectIcon, useProjectLogo } from '../projects/ProjectIcon.tsx'

// Changes is the plain pencil the dock's Changes view uses (`N.pencil`, Edit03): Edit02's underline put its ink 2.25 px below the
// label's baseline at 15 px tall, larger than every other glyph in the panel (12–13.7 px).
const G = { commit: glyph(GitCommitIcon), github: glyph(GithubIcon), changes: N.pencil, copy: glyph(Copy01Icon) }
const SECTIONS = [['account', 'Account'], ['changes', 'Changes'], ['repository', 'Repository'], ['pullRequest', 'Pull request'], ['agents', 'Agents'], ['editor', 'Editor'], ['notes', 'Notes']] as const
type Section = typeof SECTIONS[number][0]
export function EnvironmentTrigger({ threadId }: { threadId: string }) {
  const keyed = useRef(false)
  const panel = useEnvironmentPanel()
  const open = panel?.threadId === threadId && !panel.leaving
  const toggle = (keyboard = false) => {
    if (open) return closeEnvironmentPanel()
    openEnvironmentPanel(threadId, keyboard)
  }
  return <IconButton testId="environment-toggle" label="Environment" icon={N.window} active={open} onClick={() => { const keyboard = keyed.current; keyed.current = false; toggle(keyboard) }} onKeyboard={() => { keyed.current = true }} />
}

/** Keep deferred layers out of the title bar's cached island, which cannot replay their hit bounds. */
export function EnvironmentOverlay() {
  const t = useTheme()
  const g = useGlass()
  const panel = useEnvironmentPanel()
  const dock = useEnvironmentDock()
  const selected = useApp((s) => s.selectedId)
  const visible = useNav((s) => s.page === 'home' && !s.settingsOpen)
  useEffect(() => { if (panel && (!visible || selected !== panel.threadId)) closeEnvironmentPanel(true) }, [selected, visible, panel?.threadId])
  if (!panel || !visible || selected !== panel.threadId || !dock) return null
  const { threadId, leaving, keyboard } = panel
  return <motion.div
    initial={keyboard || REDUCED_MOTION ? false : { opacity: 0, translateX: 288 }}
    animate={{ opacity: leaving ? 0 : 1, translateX: leaving && !REDUCED_MOTION && !keyboard ? 288 : 0 }}
    transition={REDUCED_MOTION || keyboard ? { duration: 0 } : ENVIRONMENT_MOTION}
    onMotionComplete={() => { if (leaving) finishEnvironmentClose(panel.generation) }}
    style={{ position: 'absolute', left: dock.x + dock.width - 300, top: dock.y + 12, pointerEvents: leaving ? 'none' : 'auto' }}>
    <div testId="environment-panel" tabIndex={0} autoFocus onKeyDown={(e) => { if (e.key === 'escape') closeEnvironmentPanel() }}
      backdrop={frostBackdrop(g, 'menus', 14)}
      style={{ display: 'flex', flexDirection: 'column', width: 288, maxHeight: Math.max(120, dock.height - 24), overflow: 'scroll', padding: 6, gap: 1, borderRadius: 14, borderWidth: 1, borderColor: g.on ? g.frostRim : t.borderLight, backgroundColor: frostFill(g, 'menus', t.popover, 'frostMenu'), ...(g.on ? {} : { boxShadow: surfaceShadow(t) }), pointerEvents: leaving ? 'none' : 'auto' }}>
      <EnvironmentPanel key={threadId} threadId={threadId} />
    </div>
  </motion.div>
}

/** One line of the panel, drawn as every menu row is. `decorative`: a menu's trigger, which takes the presses itself. */
function Row({ icon, label, trailing, onClick, disabled, testId, decorative, spinning }: { icon: string; label: string; trailing?: ReactNode; onClick?: () => void; disabled?: boolean; testId?: string; decorative?: boolean; spinning?: boolean }) {
  const t = useTheme()
  const live = decorative || (!!onClick && !disabled)
  return <div testId={testId} role={onClick ? 'button' : undefined} tabIndex={onClick && !disabled ? 0 : -1} onClick={disabled ? undefined : onClick} onKeyDown={(e) => { if (!disabled && (e.key === 'enter' || e.key === 'space')) onClick?.() }}
    style={{ ...menuRow(t, { disabled }), width: '100%', minWidth: 0, pointerEvents: decorative ? 'none' : 'auto', ...(live ? { cursor: 'pointer', hover: menuFill(t, { active: true }) } : {}) }}>
    {spinning ? <MenuLead><MatrixLoader variant="orbit" /></MenuLead> : <MenuIcon source={icon} />}<MenuText>{label}</MenuText>{trailing && <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0, pointerEvents: 'none' }}>{trailing}</div>}
  </div>
}
/** A menu's trigger inside the panel lights as a row does. */
function RowMenu({ testId, width = 220, row, children }: { testId: string; width?: number; row: ReactNode; children: ReactNode }) {
  const t = useTheme()
  return <Menu testId={testId} width={width} trigger={(open) => <div style={{ display: 'flex', width: '100%', borderRadius: MENU.rowRadius, ...(open ? menuFill(t, { active: true }) : { hover: menuFill(t, { active: true }) }) }}>{row}</div>}>{children}</Menu>
}

/** The words for a failed read of the branch. A "not found" that names nothing is a guess, so it says only what to do; a machine that is away says so. */
function branchProblem(error: unknown): ProblemView {
  const view = describe(error, { action: 'load this branch', goal: 'see this branch' })
  return view.kind === 'not_found' && !view.subject ? { ...view, body: 'Try again. If it keeps failing, show details and report it.', action: { id: 'retry', label: 'Try again' } } : view
}

function EnvironmentPanel({ threadId }: { threadId: string }) {
  const t = useTheme()
  const thread = useApp((s) => s.open.thread ?? s.threads.find((th) => th.id === threadId)) as Thread | undefined
  const project = useApp((s) => s.projects.find((p) => p.id === thread?.project_id))
  const logo = useProjectLogo(project?.id)
  const [hidden, setHidden] = useState(() => load<Partial<Record<Section, boolean>>>('kybern.env.hidden', {}))
  const [notesOpen, setNotesOpen] = useState(() => load('kybern.env.notes', true))
  const [git, setGit] = useState<GitStatus | null>(null)
  const [diff, setDiff] = useState<Diff | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const [reload, setReload] = useState(0)
  const refresh = () => setReload((n) => n + 1)
  // The thread may live on another machine than this one: its git status, diff and commits are that machine's.
  const machineId = useApp((s) => s.selectedMachineId)
  useEffect(() => {
    let live = true
    setError(null)
    let client: KybernClient
    try { client = requireThreadClient(threadId, machineId) } catch (e) { setGit(null); setDiff(null); setError(e); return }
    // A new thread has no checkpoint yet. Its diff failure must not hide valid
    // repository information (branch, remotes and working-tree status).
    void Promise.allSettled([client.call('git.status', { thread_id: threadId }), client.call('threads.diff', { thread_id: threadId, include_patch: false })]).then(([status, changes]) => {
      if (!live) return
      setGit(status.status === 'fulfilled' ? status.value : null)
      setDiff(changes.status === 'fulfilled' ? changes.value : null)
      const failures = [status, changes].filter((result): result is PromiseRejectedResult => result.status === 'rejected' && !(result === changes && errorMessage(result.reason).includes('thread has no checkpoints yet')))
      // One cause usually fails both calls (Git missing, the machine away): the first is the one to explain.
      setError(failures.length ? failures[0].reason ?? new Error('Unknown failure') : null)
    })
    return () => { live = false }
  }, [threadId, machineId, reload])
  useEffect(() => onOpenEvent((e) => { if (e.thread_id === threadId && (e.kind === 'turn_completed' || e.kind === 'turn_failed')) refresh() }), [threadId])
  const cwd = (thread && threadFolder(thread)) ?? project?.path ?? ''
  const group = !!thread && isGroupThread(thread)
  const dirty = group && thread ? groupDirty(thread, diff, git) : { files: 0, repos: 0 }
  const chevron = <Icon source={N.chevronDown} size={12} color={t.textTertiary} />
  const place = placeOf({ sandbox: thread?.sandbox, machineId })
  // Only a folder on this computer opens here: not a sandbox's, nor another machine's.
  const here = activeEnvironment().local && place.kind === 'here'
  const where = place.kind === 'machine' ? machineName(place.machineId) : place.kind === 'sandbox' ? placeWords(place, machineName)! : activeEnvironment().local ? osLabels().thisComputer : activeEnvironment().name
  const web = group ? undefined : git?.remote_url
  const repository = web ? /[:/]([^/:]+\/[^/]+?)(?:\.git)?$/.exec(web)?.[1] ?? web : null
  const openRepository = web ? () => openWeb(web.replace(/^git@([^:]+):/, 'https://$1/').replace(/\.git$/, '')) : undefined
  const dirtyFiles = group ? dirty.files : git?.dirty_files ?? 0
  const files = diff?.files ?? []
  const toggleNotes = () => { setNotesOpen(!notesOpen); save('kybern.env.notes', !notesOpen) }
  const dock = (tab: DockTab) => { chooseTab(threadId, tab); setDock(threadId, { open: true }) }
  const run = async (kind: 'commit' | 'pr') => {
    if (busy) return
    setBusy(true)
    let client: KybernClient | undefined
    const stale = () => { try { return threadClient(threadId, machineId) !== client } catch { return false } }
    try {
      client = requireThreadClient(threadId, machineId)
      if (kind === 'commit') {
        const result = await client.call('git.commit', { thread_id: threadId })
        if (stale()) return
        toast('Committed', { description: result.message })
      } else {
        const result = await client.call('github.pr.create', { thread_id: threadId })
        if (stale()) return
        toast('Pull request opened', { description: result.title, action: { label: 'Open', onClick: () => openWeb(result.url) } })
      }
      refresh()
    } catch (e) { if (client && stale()) return; toastProblem(e, kind === 'commit' ? { action: 'commit', projectId: thread?.project_id } : { action: 'create the pull request', goal: 'create pull requests', projectId: thread?.project_id }) } finally { setBusy(false) }
  }
  return <>
    {/* The repository is the panel's title, and opens on the web. */}
    <div style={{ display: 'flex', alignItems: 'center', gap: 4, paddingRight: 2 }}>
      <div testId="environment-repository" role={openRepository ? 'button' : undefined} aria-label={repository ? `Open ${repository} on the web` : undefined} tabIndex={openRepository ? 0 : -1} onClick={openRepository} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') openRepository?.() }}
        style={{ ...menuRow(t), flexGrow: 1, flexShrink: 1, minWidth: 0, ...(openRepository ? { cursor: 'pointer', hover: menuFill(t, { active: true }) } : {}) }}>
        {repository && !logo ? <MenuIcon source={G.github} color={t.text} /> : <ProjectIcon menu projectId={project?.id} group={group} color={t.text} />}<MenuText weight={500}>{repository ?? project?.name ?? 'Environment'}</MenuText>
      </div>
      <OpenIn folder={cwd} here={here && !!cwd} machineId={place.kind === 'machine' ? place.machineId : undefined} />
      <Menu testId="environment-sections" align="end" width={192} trigger={() => <IconButton label="Choose what to show" icon={N.settings} size="sm" glyph={14} quiet />}>{SECTIONS.filter(([key]) => key !== 'repository' || group).map(([key, label]) => <MenuItem key={key} id={key} testId={`environment-section-${key}`} label={label} on={!hidden[key]} keepOpen onSelect={() => { const next = { ...hidden, [key]: !hidden[key] }; setHidden(next); save('kybern.env.hidden', next) }} />)}</Menu>
    </div>
    {error != null && <ProblemRow flush {...problemProps(branchProblem(error), { retry: refresh, projectId: thread?.project_id }, 'environment-problem')} />}
    {git?.is_git && <RowMenu testId="environment-branch" row={<Row decorative icon={N.branch} label={(group ? thread?.worktree?.branch : null) ?? git.branch ?? 'detached'} trailing={<>{(git.ahead || git.behind) ? <MenuTrail>{[git.ahead ? `↑${git.ahead}` : '', git.behind ? `↓${git.behind}` : ''].filter(Boolean).join(' ')}</MenuTrail> : null}{chevron}</>} />}>{git.upstream && <><MenuItem id="upstream" label={`Tracks ${git.upstream}`} disabled onSelect={() => {}} /><MenuSeparator /></>}<MenuItem id="copy" icon={G.copy} label="Copy branch name" onSelect={() => copyText(git.branch ?? '')} /></RowMenu>}
    <RowMenu testId="environment-running" width={240} row={<Row decorative icon={place.kind === 'sandbox' ? N.sandboxes : thread?.worktree ? N.worktree : N.laptop} label={where} trailing={<>{thread?.worktree && place.kind !== 'sandbox' && <MenuTrail>Worktree</MenuTrail>}{chevron}</>} />}>
      {cwd && <><MenuItem id="cwd" label={tildify(cwd, homedir())} disabled onSelect={() => {}} /><MenuSeparator /></>}
      <MenuItem id="copy" icon={G.copy} label="Copy path" disabled={!cwd} onSelect={() => copyText(cwd)} />
    </RowMenu>
    {/* A sandbox signs in on its own, so this machine's account isn't what it uses. */}
    {!hidden.account && thread && place.kind !== 'sandbox' && <ThreadAccount thread={thread} machineId={place.kind === 'machine' ? place.machineId : undefined} />}
    {!hidden.changes && <Row testId="environment-changes" icon={G.changes} label={files.length ? 'Changes' : 'No changes'} disabled={!files.length} onClick={() => dock('changes')} trailing={files.length > 0 && <><Label color={t.green} size={12} lineHeight={16}>{`+${files.reduce((n, f) => n + f.additions, 0)}`}</Label><Label color={t.red} size={12} lineHeight={16}>{`−${files.reduce((n, f) => n + f.deletions, 0)}`}</Label></>} />}
    {git?.is_git && dirtyFiles > 0 && <div style={{ display: 'flex', paddingLeft: MENU.px, paddingRight: MENU.px, paddingTop: 6, paddingBottom: 6 }}><Button testId="environment-commit" block icon={G.commit} busy={busy} disabled={busy} onClick={() => void run('commit')}>{group ? `Commit and push ${commitDetail(dirty.files, dirty.repos)}` : `Commit and push ${dirtyFiles} ${dirtyFiles === 1 ? 'file' : 'files'}`}</Button></div>}
    <MenuLine />
    {/* A group: one row per repository and one pull request per changed repository (`dock/GroupDiff.tsx`). */}
    {group && thread && (!hidden.repository || !hidden.pullRequest) && <><GroupEnvironmentRows thread={thread} diff={diff} git={git} onChanged={refresh}
      divider={null}
      title={() => null}
      row={({ key, busy, detail, ...props }) => detail
        ? <div key={key} style={{ display: 'flex', flexDirection: 'column' }}><Row {...props} spinning={busy} /><Label color={t.textTertiary} size={12} lineHeight={16} style={{ paddingLeft: MENU.px + MENU.slot + MENU.gap, paddingRight: MENU.px, paddingBottom: 4 }}>{detail}</Label></div>
        : <Row key={key} {...props} spinning={busy} />} /></>}
    {!group && !hidden.pullRequest && git?.is_git && (git.pull_request ? <Row testId="environment-pr" icon={N.pullRequest} label={`#${git.pull_request.number} ${git.pull_request.title}`} trailing={git.pull_request.is_draft && <MenuTrail>Draft</MenuTrail>} onClick={() => openTab(threadId, { kind: 'review' })} /> : <Row testId="environment-pr-create" icon={N.pullRequest} spinning={busy} label="Create pull request" disabled={busy || !git.remote_url} onClick={() => void run('pr')} />)}
    {!hidden.editor && <Row testId="environment-editor" icon={N.layoutSidebar} label="Editor view" onClick={() => dock('explorer')} />}
    {!hidden.agents && thread && <ThreadAgents thread={thread} machineId={machineId ?? undefined} reload={reload} onAll={() => dock('agents')} divider={<MenuLine />} />}
    {!hidden.notes && <><MenuLine /><div testId="environment-notes-toggle" role="button" tabIndex={0} aria-expanded={notesOpen} onClick={toggleNotes} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') toggleNotes() }} style={{ ...menuRow(t), cursor: 'pointer', hover: menuFill(t, { active: true }) }}><MenuLead><Icon source={notesOpen ? N.chevronDown : N.chevronRight} size={12} color={t.textTertiary} /></MenuLead><MenuText>Notes</MenuText></div>{notesOpen && <div style={{ display: 'flex', flexDirection: 'column', paddingTop: 2 }}><ThreadNote key={threadId} threadId={threadId} /></div>}</>}
  </>
}
