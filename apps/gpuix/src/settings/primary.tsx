import { activeEnvironment } from '../shell/environment.ts'
import { problemSentence } from '../problems/sentence.ts'
import { AntigravitySetup } from './Antigravity.tsx'
import { AutoCompactRow, IdleCompactionRow } from './Compaction.tsx'
import { AUTO_COMPACT_HARNESSES } from '../../../../packages/kybern-client/src/compaction.ts'
import { Notifications } from './Notifications.tsx'
import { AGENT_INSET, InstalledAgents } from './InstalledAgents.tsx'
import { AcpAgents } from './AcpAgents.tsx'
import { load, save } from '../shell/persist.ts'
import { useState, useSyncExternalStore } from 'react'
import { globalNotesHome, setGlobalNotesHome, watchGlobalNotesHome } from '../notes/home.ts'
import { PERMISSION_HINT, PERMISSION_LABEL } from '../shared/lib/format.ts'
import { AUTONOMY_OPTIONS, WORKSPACE_OPTIONS, COORDINATOR_ROLES, COORDINATOR_SETTINGS_COPY as COPY, autonomyHint, effectiveCoordinatorSettings, withGlobalRoleDefault } from '../../../../packages/kybern-client/src/coordinatorSettings.ts'
import type { OlderAfter, PermissionMode, ProviderKind, ProviderStatus, OrchestrationSettings, RoleDefault } from '../../../../packages/kybern-client/src/types.ts'
import { OLDER_AFTER_CHOICES, olderAfter } from '../../../../packages/kybern-client/src/older.ts'
import { oneGrokBuild } from '../../../../packages/kybern-client/src/grokBuild.ts'
import { ROTATION_COPY, rotationBudgetChoices } from '../../../../packages/kybern-client/src/rotation.ts'
import { ASK_DEADLINE_DEFAULTS, askDeadlineOptions } from '../../../../packages/kybern-client/src/requestCards.ts'
import { getClient, useApp } from '../state.ts'
import { useNav } from '../nav/store.ts'
import { loadProviders } from '../nav/live.ts'
import { providerLabel } from '../sidebar/model.ts'
import { Label, useTheme, tone } from '../ui.tsx'
import { FONT_MONO } from '../theme.ts'
import { N } from '../nav/glyphs.ts'
import { Chevron } from '../motion/Chevron.tsx'
import { Row, Section, Select, SubRow } from './controls.tsx'
import { Button } from '../kit/Button.tsx'
import { NumberField } from '../kit/NumberField.tsx'
import { TextField } from '../kit/Field.tsx'
import { Switch } from '../kit/Switch.tsx'
import { latestSettings, updateSettings, useSettings } from './store.ts'
import { setAppearance, useAppearance } from './appearance.ts'
import { useResource } from './resource.ts'
import { RowTitle, RowValue } from './type.tsx'
import { defaultEditor, installedEditors, setDefaultEditor } from '../dock/editors.ts'
import { setWrapLines, useWrapLines } from '../dock/filePrefs.ts'

export function General() {
  const { settings: s } = useSettings()
  const providers = useNav((s) => s.providers)
  const notesHome = useSyncExternalStore(watchGlobalNotesHome, globalNotesHome)
  const [ask, setAsk] = useState(() => load('kybern.askBeforeClose', true))
  if (!s) return null
  return <>
    <Section title="New threads">
      <Row title="Default agent" shared="default_provider"><Select label="Default agent" testId="settings-default-agent" value={s.default_provider} onChange={(value) => void updateSettings({ default_provider: value as ProviderKind })} options={[...oneGrokBuild(providers, { current: s.default_provider }).map((p) => ({ value: p.kind, label: p.display_name, disabled: !p.available, mark: p.kind })), ...(providers.some((p) => p.kind === s.default_provider) ? [] : [{ value: s.default_provider, label: providerLabel(s.default_provider), mark: s.default_provider }])]} /></Row>
      <Row title="Default permissions" description={PERMISSION_HINT[s.default_permission_mode]} shared="default_permission_mode"><Select label="Default permissions" testId="settings-permissions" value={s.default_permission_mode} onChange={(value) => void updateSettings({ default_permission_mode: value as PermissionMode })} options={Object.entries(PERMISSION_LABEL).map(([value, label]) => ({ value, label }))} /></Row>
      <Row title="Use a worktree for new threads" description="Each thread gets its own branch and folder." shared="worktrees_default"><Switch aria-label="Use a worktree for new threads" testId="settings-worktrees" checked={s.worktrees_default} onCheckedChange={(worktrees_default) => void updateSettings({ worktrees_default })} /></Row>
    </Section>
    <Section title="Threads">
      <Row title="Generate thread titles" shared="generate_titles"><Switch aria-label="Generate thread titles" testId="settings-titles" checked={s.generate_titles} onCheckedChange={(generate_titles) => void updateSettings({ generate_titles })} /></Row>
      {s.older_after !== undefined && <Row title="Move inactive threads to Done" shared="older_after"><Select label="Move inactive threads to Done" testId="settings-older-after" value={olderAfter(s)} onChange={(value) => void updateSettings({ older_after: value as OlderAfter })} options={[...OLDER_AFTER_CHOICES]} /></Row>}
      <Row title="Remove worktrees of archived threads" description="Only clean, merged ones. Branches stay." shared="automatic_worktree_cleanup"><Switch aria-label="Remove worktrees of archived threads" testId="settings-cleanup" checked={s.automatic_worktree_cleanup ?? false} onCheckedChange={(automatic_worktree_cleanup) => void updateSettings({ automatic_worktree_cleanup })} /></Row>
      <Row title="Ask before closing while threads work"><Switch testId="settings-close-confirmation" aria-label="Ask before closing while threads work" checked={ask} onCheckedChange={value => { save('kybern.askBeforeClose', value); setAsk(value) }} /></Row>
    </Section>
    <Notifications />
    <Section title="Notes and files">
      <Row title="Global notes"><Select label="Global notes" testId="settings-global-notes" value={notesHome} onChange={(value) => setGlobalNotesHome(value as 'shared' | 'separate')} options={[{ value: 'shared', label: 'Shared across environments' }, { value: 'separate', label: 'Separate per environment' }]} /></Row>
      <OpenFilesRow />
      <WrapLinesRow />
      {(s.preview_allowed_folders ?? []).length > 0 && <PreviewFolders key="preview" />}
    </Section>
  </>
}

/** File tabs (ADE-60/61): the editor "Open in" and ⌘⇧O use. Kept on this computer, as is whether long lines wrap. */
function OpenFilesRow() {
  const editors = installedEditors()
  const [editor, setEditor] = useState(() => defaultEditor()?.id ?? '')
  return <Row title="Open files in" description={editors.length ? undefined : 'No code editor was found in Applications. Install one to open files from their tabs.'}>
    {editors.length > 0 && <Select label="Open files in" testId="settings-file-editor" value={editor} onChange={(value) => { setDefaultEditor(value); setEditor(value) }} options={editors.map((candidate) => ({ value: candidate.id, label: candidate.name }))} />}
  </Row>
}

function WrapLinesRow() {
  const wrap = useWrapLines()
  return <Row title="Wrap lines"><Switch aria-label="Wrap lines" testId="settings-file-wrap" checked={wrap} onCheckedChange={setWrapLines} /></Row>
}

/** Folders outside a project that the user allowed Preview to serve files from (`PreviewFoldersRow`). */
function PreviewFolders() {
  const t = useTheme()
  const { settings } = useSettings()
  const folders = settings?.preview_allowed_folders ?? []
  return <Row title="Preview folders" description="Pages in these folders can open in Preview."><div testId="preview-folders" style={{ display: 'flex', flexDirection: 'column', gap: 4, width: 320, maxWidth: '100%' }}>{folders.map((folder, index) => <div key={folder} testId={`preview-folder-${index}`} style={{ display: 'flex', alignItems: 'center', gap: 4, height: 28, paddingLeft: 10, paddingRight: 4, borderRadius: 6, backgroundColor: t.v('--color-background-elevated-secondary') }}><Label color={tone(t, 0.85)} size={11} lineHeight={16} font={FONT_MONO} truncate style={{ flexGrow: 1 }}>{startTruncate(folder)}</Label><Button testId={`preview-folder-remove-${index}`} size="sm" variant="ghost" label={`Remove ${folder}`} onClick={() => void updateSettings({ preview_allowed_folders: folders.filter((p) => p !== folder) })}>Remove</Button></div>)}</div></Row>
}

/** The desktop truncates the start of a path (`dir="rtl"`), so the folder's own name stays visible. */
const startTruncate = (path: string, max = 34) => path.length > max ? `…${path.slice(path.length - max + 1)}` : path

/** The agents first: each opens to its own settings. Below them, what holds for every agent. */
export function Agents() {
  const { settings: s } = useSettings()
  const providers = useNav((s) => s.providers)
  if (!s) return null
  return <>
    <InstalledAgents providers={oneGrokBuild(providers, { current: s.default_provider }).filter((p) => p.kind !== 'acp')} customBinary={(kind) => !!s.providers[kind]?.binary} settingsOf={agentSettings} />
    <AcpAgents />
    <Section id="compaction" title="Threads">
      <IdleCompactionRow />
      <AskDeadlineRow />
      <Row title="Tell agents about Kybern" description="So they can show images, link tasks and reach other threads." shared="tell_agents_about_kybern"><Switch aria-label="Tell agents about Kybern" checked={s.tell_agents_about_kybern ?? true} onCheckedChange={(tell_agents_about_kybern) => void updateSettings({ tell_agents_about_kybern })} /></Row>
    </Section>
    <Section title="Updates">
      <Row title="Update agents automatically" shared="auto_update_harnesses"><Switch aria-label="Update agents automatically" testId="settings-harness-updates" checked={s.auto_update_harnesses} onCheckedChange={(auto_update_harnesses) => void updateSettings({ auto_update_harnesses })} /></Row>
      <Row title="Check for new versions" description="Once a day. Nothing about you is sent." shared="check_harness_versions"><Switch aria-label="Check for new versions" testId="settings-harness-versions" checked={s.check_harness_versions ?? true} onCheckedChange={(check_harness_versions) => void updateSettings({ check_harness_versions })} /></Row>
    </Section>
  </>
}

/** What one agent alone can set, as rows under its own (`InstalledAgents`). */
const agentSettings = (provider: ProviderStatus) => [
  provider.available && AUTO_COMPACT_HARNESSES.includes(provider.kind) && <AutoCompactRow key="compact" provider={provider} />,
  provider.kind === 'omp' && <OmpProfiles key="profiles" />,
  provider.kind === 'antigravity' && <AntigravitySetup key="antigravity" />,
].filter((row) => !!row)

/** Agents that start agents: the limits, then how the Coordinator works. */
export function Delegation() {
  const { settings: s } = useSettings()
  if (!s) return null
  const current = s.orchestration
  const effective = effectiveCoordinatorSettings(current, null)
  const change = (patch: Partial<OrchestrationSettings>) => void updateSettings({ orchestration: { ...latestSettings()!.orchestration, ...patch } })
  return <>
    <Section title="Limits">
      <Row title="Active agents per thread" shared="orchestration"><NumberField label="Active agents per thread" testId="settings-max-agents" min={1} max={16} value={current.max_active_children} onCommit={(max_active_children) => change({ max_active_children })} /></Row>
      <Row title="Active agents per Coordinator"><NumberField label="Active agents per Coordinator" min={1} max={16} value={current.lead_max_children} onCommit={(lead_max_children) => change({ lead_max_children })} /></Row>
      <Row title="Delegation depth" description="2 lets delegated agents delegate again."><NumberField label="Delegation depth" min={1} max={4} value={current.max_depth} onCommit={(max_depth) => change({ max_depth })} /></Row>
    </Section>
    <Section title={COPY.section}>
      <Row title={COPY.autonomy} description={autonomyHint(effective.lead_autonomy)}><Select label={COPY.autonomy} value={effective.lead_autonomy} options={AUTONOMY_OPTIONS} onChange={(v) => change({ lead_autonomy: v as OrchestrationSettings['lead_autonomy'] })} /></Row>
      <Row title={COPY.workspace}><Select label={COPY.workspace} value={effective.lead_workspace} options={WORKSPACE_OPTIONS} onChange={(v) => change({ lead_workspace: v as OrchestrationSettings['lead_workspace'] })} /></Row>
      <Row title={COPY.push} description={COPY.pushDetail}><Switch aria-label={COPY.push} checked={effective.lead_push_without_asking} onCheckedChange={(lead_push_without_asking) => change({ lead_push_without_asking })} /></Row>
      <Row title="Refresh its context at" description="Past this size it goes on in a fresh session with a handoff." shared="orchestration"><Select label={ROTATION_COPY.settingTitle} testId="settings-rotation-budget" compact value={String(effective.rotation_budget_tokens)} options={rotationBudgetChoices(effective.rotation_budget_tokens)} onChange={(v) => change({ rotation_budget_tokens: Number(v) })} /></Row>
    </Section>
    <Section title={COPY.models}>
      {COORDINATOR_ROLES.map(({ role, label }) => <RoleRow key={role} label={label} value={current.role_defaults?.[role]} onChange={(value) => void updateSettings({ orchestration: withGlobalRoleDefault(latestSettings()!.orchestration, role, value) })} />)}
    </Section>
    <CoordinatorMcpTools />
  </>
}

/** Questions with a deadline (`kybern_ask_user`): whether agents may set one and the longest wait, in one choice. Never on approvals. */
export function AskDeadlineRow() {
  const { settings: s } = useSettings()
  if (!s) return null
  const deadlines = s.ask_deadlines ?? ASK_DEADLINE_DEFAULTS
  const choose = (value: string) => void updateSettings({ ask_deadlines: { ...(latestSettings()!.ask_deadlines ?? ASK_DEADLINE_DEFAULTS), ...(value === 'never' ? { enabled: false } : { enabled: true, max_seconds: Number(value) }) } })
  return <Row title="Let agents go on without your answer" description="They take the default answer of a question once its time is up." shared="ask_deadlines">
    <Select label="Let agents go on without your answer" testId="settings-ask-deadlines" value={deadlines.enabled ? String(deadlines.max_seconds) : 'never'} options={[{ value: 'never', label: 'Never' }, ...askDeadlineOptions(deadlines.max_seconds).map((option) => ({ ...option, label: `Within ${option.label}` }))]} onChange={choose} />
  </Row>
}

function RoleRow({ label, value, onChange }: { label: string; value?: RoleDefault; onChange: (value: RoleDefault | null) => void }) {
  const providers = useNav((s) => s.providers)
  const chosen = providers.find((p) => p.kind === value?.provider?.kind)
  return <Row title={label}><div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><Select label={`${label} agent`} value={value?.provider?.kind ?? ''} onChange={(kind) => onChange(kind ? { provider: { kind: kind as ProviderKind, instance: 'default' } } : null)} options={[{ value: '', label: COPY.sameAsCoordinator }, ...oneGrokBuild(providers.filter((p) => p.available), { current: value?.provider?.kind }).map((p) => ({ value: p.kind, label: p.display_name, mark: p.kind }))]} />{chosen && <Select label={`${label} model`} value={value?.model ?? ''} onChange={(model) => onChange({ ...value, model: model || null })} options={[{ value: '', label: 'Default model' }, ...(chosen.models ?? []).map((m) => ({ value: m.id, label: m.display_name || m.id }))]} />}{chosen?.supported_efforts?.length ? <Select label={`${label} effort`} value={value?.effort ?? ''} onChange={(effort) => onChange({ ...value, effort: effort || null })} options={[{ value: '', label: 'Default effort' }, ...chosen.supported_efforts.map((value) => ({ value, label: value }))]} /> : null}</div></Row>
}

function ProfileField({ value, onSave, inherit }: { value?: string; onSave: (value: string) => void; inherit: string }) {
  const [naming, setNaming] = useState(false)
  const [draft, setDraft] = useState(value ?? '')
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><Select label="OMP profile source" value={naming || (value && value !== 'default') ? 'named' : value === 'default' ? 'default' : 'inherit'} options={[{ value: 'inherit', label: inherit }, { value: 'default', label: 'OMP default' }, { value: 'named', label: 'Named profile' }]} onChange={(mode) => { setNaming(mode === 'named'); if (mode !== 'named') onSave(mode === 'inherit' ? '' : 'default') }} />{(naming || (value && value !== 'default')) && <TextField label="Profile name" value={draft} onChange={setDraft} placeholder="Profile name" onBlur={() => { if (draft.trim() && draft.trim() !== value) onSave(draft.trim()) }} onSubmit={() => { if (draft.trim()) onSave(draft.trim()) }} />}</div>
}

function OmpProfiles() {
  const t = useTheme()
  const { settings: s } = useSettings()
  const projects = useApp((s) => s.projects)
  const [project, setProject] = useState(projects[0]?.path ?? '')
  if (!s) return null
  const omp = s.providers.omp ?? { env: {} }
  const save = (value: string, project?: string) => {
    const settings = latestSettings()!
    const current = settings.providers.omp ?? { env: {} }
    const next = { ...current, env: { ...current.env }, project_profiles: { ...current.project_profiles } }
    if (project) { if (value) next.project_profiles[project] = value; else delete next.project_profiles[project] }
    else { if (value) next.env.OMP_PROFILE = value; else delete next.env.OMP_PROFILE }
    void updateSettings({ providers: { ...settings.providers, omp: next } })
  }
  return <>
    <SubRow inset={AGENT_INSET}><Row title="Profile"><ProfileField key={`default:${omp.env.OMP_PROFILE}`} value={omp.env.OMP_PROFILE} inherit="Use environment" onSave={(value) => save(value)} /></Row></SubRow>
    {projects.length > 0 && <SubRow inset={AGENT_INSET}><Row title="Profile for one project"><div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}><Select label="Choose project" testId="omp-project-overrides" value={project} onChange={setProject} options={projects.map((p) => ({ value: p.path, label: p.name }))} /><ProfileField key={`${project}:${omp.project_profiles?.[project]}`} value={omp.project_profiles?.[project]} inherit="Same as above" onSave={(value) => save(value, project)} /></div></Row></SubRow>}
  </>
}

export { About } from './About.tsx'

/** Server names come from native configuration; toggles persist a machine-local allowlist. Hidden while the MCP gateway is on. */
export function CoordinatorMcpTools() {
  const { settings: s } = useSettings()
  const projectId = useApp((s) => s.open.thread?.project_id ?? s.draft.projectId)
  const catalog = useResource('providers.list', projectId ? { project_id: projectId } : {})
  const servers = catalog.data?.coordinator_mcp_servers ?? {}
  // With the MCP gateway on, the daemon folds these choices into each thread's Tools switches.
  if (!s || s.mcp_gateway?.enabled || !Object.values(servers).some((names) => names?.length)) return null
  return <CoordinatorMcpToolsView servers={servers} allowed={s.coordinator_mcp_servers ?? {}} onChange={(provider, name, checked) => {
    const current = latestSettings()!.coordinator_mcp_servers ?? {}
    const allowed = current[provider] ?? []
    void updateSettings({ coordinator_mcp_servers: { ...current, [provider]: checked ? [...new Set([...allowed, name])] : allowed.filter((server) => server !== name) } })
  }} />
}

export function CoordinatorMcpToolsView({ servers, allowed, onChange }: { servers: Partial<Record<ProviderKind, string[]>>; allowed: Partial<Record<ProviderKind, string[]>>; onChange: (provider: ProviderKind, name: string, checked: boolean) => void }) {
  if (!Object.values(servers).some((names) => names?.length)) return null
  return <Section title="Tools the Coordinator may use">
    {Object.entries(servers).map(([provider, names]) => <div key={provider}>
      <Row title={providerLabel(provider as ProviderKind)} />
      {(names ?? []).map((name) => <Row key={name} title={name}><Switch aria-label={name} testId={"settings-coordinator-mcp-" + provider + "-" + name} checked={allowed[provider as ProviderKind]?.includes(name) ?? false} onCheckedChange={(checked) => onChange(provider as ProviderKind, name, checked)} /></Row>)}
    </div>)}
  </Section>
}
