// Settings → Tools (the tab id stays `integrations`). On a daemon with the MCP gateway: its switch on top; off, the page is the
// Integrations page it always was; on, "Your servers" (grouped Signed in, Needs sign-in, Other, as T3 Code does) and "Found in your
// agents" (servers the harness configs name, each with Add). Every server is one compact row: name, status and what it is, Sign in
// when it needs one, its on/off switch, and the rest (Edit, Sign out, process, sharing, Check again, Remove) in its ··· menu.
import { useEffect, useState, type ReactNode } from 'react'
import { asError } from '../../../../packages/kybern-client/src/problem.ts'
import type { McpFoundServer, McpServer, McpServerEntry, McpServersListResult } from '../../../../packages/kybern-client/src/types.ts'
import { AgentTile } from '../kit/AgentTile.tsx'
import { AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { Button } from '../kit/Button.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { ProblemRow } from '../kit/Problem.tsx'
import { Switch } from '../kit/Switch.tsx'
import { toneColor } from '../kit/tone.ts'
import { ICONS } from '../icons.tsx'
import { clearFocusedServer, useFocusedServer } from '../mcp/focus.ts'
import { draftFromFound, draftFromServer, emptyDraft, foundAction, groupServers, isFull, keepStatuses, MCP_GATEWAY_FEATURE, serverSummary, statusLabel, statusTone, unsupportedWhy, type ServerDraft } from '../mcp/model.ts'
import { ServerDialog } from '../mcp/ServerDialog.tsx'
import { SignInPanel } from '../mcp/SignInPanel.tsx'
import { forgetSignIn, onSignedIn, signInTo, usePendingSignIn } from '../mcp/signIn.ts'
import { N } from '../nav/glyphs.ts'
import { Menu, MenuCheckboxItem, MenuItem, MenuLabel, MenuSeparator } from '../nav/overlay.tsx'
import { settingsCardStyle, useGlass } from '../platform/glass.ts'
import { describe } from '../problems/describe.ts'
import { ProblemLine } from '../problems/Line.tsx'
import { problemProps } from '../problems/props.ts'
import { toastProblem } from '../problems/toast.ts'
import { getClient, requireClient, useApp } from '../state.ts'
import { FONT_MONO } from '../theme.ts'
import { Label, useTheme } from '../ui.tsx'
import { PageBlock, Row, Section } from './controls.tsx'
import { Integrations } from './Integrations.tsx'
import { useResource } from './resource.ts'
import { latestSettings, updateSettings, useSettings } from './store.ts'

/** Whether the connected daemon has the gateway (re-read on reconnection). */
export function useGatewaySupported(): boolean {
  const status = useApp((s) => s.status)
  return status === 'open' && !!getClient()?.info?.features?.includes(MCP_GATEWAY_FEATURE)
}

export function Tools() {
  const { settings } = useSettings()
  const supported = useGatewaySupported()
  if (!settings) return null
  if (!supported) return <Integrations />
  const on = !!settings.mcp_gateway?.enabled
  const toggle = (enabled: boolean) => void updateSettings({ mcp_gateway: { ...latestSettings()!.mcp_gateway, enabled } })
  return <>
    <SwitchCard>
      <Row title="MCP gateway" description="One list of MCP servers for every agent. Kybern keeps their sign-ins, so agents never see them." testId="mcp-gateway-row">
        <Switch aria-label="MCP gateway" testId="mcp-gateway-switch" checked={on} onCheckedChange={toggle} />
      </Row>
    </SwitchCard>
    {on ? <Gateway /> : <Integrations />}
  </>
}

/** A single settings card with no section title above it, spaced like a section. */
function SwitchCard({ children }: { children: ReactNode }) {
  const t = useTheme()
  const g = useGlass()
  return <PageBlock><div style={{ display: 'flex', flexDirection: 'column', marginBottom: 30, ...settingsCardStyle(t, g) }}><GlassEdge radius={12} color={g.highlight} />{children}</div></PageBlock>
}

/** The connected daemon's list, checked when the page opens and every 10 s while it stays open. */
function useServerList() {
  const status = useApp((s) => s.status)
  const [list, setList] = useState<McpServersListResult | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [generation, setGeneration] = useState(0)
  useEffect(() => {
    const client = getClient()
    if (!client || status !== 'open') return
    let live = true
    const read = () => client.call('mcp.servers.list', { probe: true }).then((next) => { if (live) { setList(next); setError(null) } }, (e) => { if (live) setError(asError(e)) })
    void read()
    const timer = setInterval(() => void read(), 10_000)
    const off = onSignedIn((_server, machineId) => { if (!machineId) void read() })
    return () => { live = false; clearInterval(timer); off() }
  }, [status, generation])
  return {
    list,
    error,
    refresh: () => setGeneration((value) => value + 1),
    /** A list a save or removal answered with. */
    adopt: (next: McpServersListResult) => setList((shown) => keepStatuses(shown, next)),
    patch: (name: string, patch: Partial<McpServerEntry>) => setList((shown) => shown && { ...shown, servers: shown.servers.map((entry) => (entry.name === name ? { ...entry, ...patch } : entry)) }),
  }
}

interface Editing { draft: ServerDraft; dropped?: readonly string[] }

function Gateway() {
  const servers = useServerList()
  const found = useResource('mcp.found', {})
  const [editing, setEditing] = useState<Editing | null>(null)
  const entries = servers.list?.servers ?? []
  const names = entries.map((entry) => entry.name)
  const full = isFull(names.length)
  const changed = (next: McpServersListResult) => { servers.adopt(next); servers.refresh(); found.refresh() }
  const actions: RowActions = {
    save: async (entry, patch) => {
      const server: McpServer = { ...entry.server, ...patch }
      servers.patch(entry.name, { server })
      try { changed(await requireClient().call('mcp.servers.save', { name: entry.name, server })) }
      catch (error) { toastProblem(error, { action: `save ${entry.name}` }); servers.refresh() }
    },
    remove: async (name) => {
      try { changed(await requireClient().call('mcp.servers.remove', { name })) }
      catch (error) { toastProblem(error, { action: `remove ${name}` }) }
    },
    signOut: async (name) => {
      try { changed(await requireClient().call('mcp.signout', { name })) }
      catch (error) { toastProblem(error, { action: `sign out of ${name}` }) }
    },
    check: async (name, quiet = false) => {
      try {
        const entry = await requireClient().call('mcp.check', { name })
        servers.patch(name, entry)
        if (entry.signed_in) forgetSignIn(name)
      } catch (error) { if (!quiet) toastProblem(error, { action: `check ${name}` }) }
    },
    edit: (entry) => setEditing({ draft: draftFromServer(entry.name, entry.server) }),
  }
  const groups = groupServers(entries)
  const add = <Button testId="mcp-add-server" size="sm" icon={N.plus} disabled={!servers.list || full} onClick={() => setEditing({ draft: emptyDraft() })}>Add server</Button>
  return <>
    <Section id="mcp-servers" title="Your servers" accessory={add}>
      {servers.error && !servers.list ? <div key="error" style={{ display: 'flex', flexDirection: 'column', padding: 12 }}><ProblemLine error={servers.error} action="read your MCP servers" retry={servers.refresh} testId="mcp-servers-problem" /></div>
        : !servers.list ? <Row key="loading" title="Reading servers…" />
        : !entries.length ? <Row key="empty" title="No servers yet" description={found.data?.servers.some((server) => !server.added) ? 'Add one, or add one your agents already use from the list below.' : undefined} />
        : groups.flatMap((group) => [
          ...(groups.length > 1 ? [<GroupLabel key={`group:${group.group}`}>{group.label}</GroupLabel>] : []),
          ...group.entries.map((entry) => <ServerRow key={entry.name} entry={entry} actions={actions} />),
        ])}
    </Section>
    {!!found.data?.servers.length && <Section title="Found in your agents">
      {found.data.servers.map((server) => <FoundRow key={server.name} server={server} full={full} onAdd={() => setEditing({ draft: draftFromFound(server), dropped: server.dropped ?? [] })} />)}
    </Section>}
    {editing && <ServerDialog
      initial={editing.draft}
      dropped={editing.dropped}
      taken={names.filter((name) => name !== editing.draft.previousName)}
      onClose={() => setEditing(null)}
      onSaved={(next) => { setEditing(null); changed(next) }}
    />}
  </>
}

interface RowActions {
  save: (entry: McpServerEntry, patch: Partial<McpServer>) => Promise<void>
  remove: (name: string) => Promise<void>
  signOut: (name: string) => Promise<void>
  check: (name: string, quiet?: boolean) => Promise<void>
  edit: (entry: McpServerEntry) => void
}

function GroupLabel({ children }: { children: string }) {
  const t = useTheme()
  return <div style={{ display: 'flex', paddingLeft: 18, paddingRight: 18, paddingTop: 10, paddingBottom: 6 }}><Label color={t.textSecondary} size={12} lineHeight={16} weight={500}>{children}</Label></div>
}

/** A panel under a row, lined up with the row's text. */
function Inset({ children }: { children: ReactNode }) {
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 18, paddingRight: 18, paddingBottom: 16, minWidth: 0 }}>{children}</div>
}

function ServerRow({ entry, actions }: { entry: McpServerEntry; actions: RowActions }) {
  const t = useTheme()
  const sign = usePendingSignIn(entry.name)
  const focused = useFocusedServer()
  const [lit, setLit] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const { name, server } = entry
  const stdio = server.transport.type === 'stdio'
  const waiting = sign?.phase === 'waiting'
  // While the browser is open, look again every 3 s so the row turns Signed in without waiting for the page's next check.
  useEffect(() => {
    if (!waiting) return
    const timer = setInterval(() => void actions.check(name, true), 3000)
    return () => clearInterval(timer)
  }, [waiting, name])
  useEffect(() => { if (entry.signed_in) forgetSignIn(name) }, [entry.signed_in, name])
  // "Open Settings" on this server's problem: light the row once.
  useEffect(() => {
    if (focused !== name) return
    clearFocusedServer(); setLit(true)
    const timer = setTimeout(() => setLit(false), 1200)
    return () => clearTimeout(timer)
  }, [focused, name])
  const problem = entry.problem && entry.problem.kind !== 'mcp_sign_in_required' ? entry.problem : null
  return <div testId={`mcp-server-${name}`} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, ...(lit ? { backgroundColor: t.v('--sidebar-accent-active') } : {}) }}>
    <Row title={name} description={<StatusLine entry={entry} />}>
      {entry.status === 'needs_sign_in' && !entry.signed_in && <Button testId={`mcp-server-sign-in-${name}`} size="sm" busy={sign?.phase === 'starting'} disabled={!!sign} onClick={() => void signInTo(name)}>Sign in</Button>}
      <Switch aria-label={`Use ${name}`} testId={`mcp-server-enabled-${name}`} checked={server.enabled !== false} onCheckedChange={(enabled) => void actions.save(entry, { enabled })} />
      <Menu
        testId={`mcp-server-menu-${name}`}
        align="end"
        minWidth={232}
        trigger={() => <div style={{ display: 'flex' }}><IconButton testId={`mcp-server-more-${name}`} icon={ICONS.ellipsis} label={`More for ${name}`} glyph={16} onClick={() => {}} /></div>}
      >
        <MenuItem id="edit" testId={`mcp-server-edit-${name}`} label="Edit…" onSelect={() => actions.edit(entry)} />
        {entry.signed_in && <MenuItem id="sign-out" testId={`mcp-server-sign-out-${name}`} label="Sign out" onSelect={() => void actions.signOut(name)} />}
        <MenuItem id="check" label="Check again" onSelect={() => void actions.check(name)} />
        {stdio && <>
          <MenuSeparator />
          <MenuLabel>Process</MenuLabel>
          <MenuItem id="shared" testId={`mcp-server-shared-${name}`} label="Shared" checked={server.process !== 'per_session'} onSelect={() => void actions.save(entry, { process: 'shared' })} />
          <MenuItem id="per-session" testId={`mcp-server-per-session-${name}`} label="One per session" checked={server.process === 'per_session'} onSelect={() => void actions.save(entry, { process: 'per_session' })} />
        </>}
        <MenuSeparator />
        <MenuCheckboxItem id="share" testId={`mcp-server-share-${name}`} label="Available to my other machines" checked={server.share_with_machines !== false} onCheckedChange={(share_with_machines) => void actions.save(entry, { share_with_machines })} />
        <MenuSeparator />
        <MenuItem id="remove" testId={`mcp-server-remove-${name}`} label={`Remove ${name}…`} destructive onSelect={() => setConfirming(true)} />
      </Menu>
    </Row>
    {problem && <Inset><ProblemRow flush {...problemProps(describe({ data: { problem } }, { action: `start ${name}` }), { retry: () => void actions.check(name) }, `mcp-server-problem-${name}`)} /></Inset>}
    {sign && <Inset><SignInPanel sign={sign} testId={`mcp-server-sign-in-panel-${name}`} /></Inset>}
    <AlertDialog open={confirming} onOpenChange={setConfirming} width={448} testId="mcp-server-remove">
      <AlertDialogHeader>
        <AlertDialogTitle>{`Remove ${name}?`}</AlertDialogTitle>
        <AlertDialogDescription>{entry.signed_in ? 'Agents lose it in their next session, and Kybern forgets its sign-in and saved values.' : 'Agents lose it in their next session, and Kybern forgets its saved values.'}</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogClose variant="outline" testId="mcp-server-remove-cancel">Cancel</AlertDialogClose>
        <AlertDialogClose variant="destructive" testId="mcp-server-remove-confirm" onClick={() => void actions.remove(name)}>{`Remove ${name}`}</AlertDialogClose>
      </AlertDialogFooter>
    </AlertDialog>
  </div>
}

/** Its status (a dot in the status's tone) and what it is: the command line or the host. */
function StatusLine({ entry }: { entry: McpServerEntry }) {
  const t = useTheme()
  const tone = statusTone(entry.status)
  return <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
    <div style={{ width: 7, height: 7, borderRadius: 4, flexShrink: 0, backgroundColor: toneColor(t, tone) }} />
    <Label color={tone === 'danger' ? t.red : tone === 'warning' ? t.warning : t.textSecondary} size={13} lineHeight={19.5} style={{ flexShrink: 0 }}>{statusLabel(entry.status)}</Label>
    <Label color={t.textTertiary} size={13} lineHeight={19.5} style={{ flexShrink: 0 }}>·</Label>
    <Label color={t.textSecondary} size={12} lineHeight={19.5} font={FONT_MONO} truncate style={{ flexShrink: 1, minWidth: 0 }}>{serverSummary(entry.server.transport)}</Label>
  </div>
}

/** A server an agent's own config names: the agent's logo, where it came from, and Add / Added / Unsupported. */
function FoundRow({ server, full, onAdd }: { server: McpFoundServer; full: boolean; onAdd: () => void }) {
  const t = useTheme()
  const first = server.sources[0]
  const action = foundAction(server, full)
  const lines = server.sources.map((source) => [source.agent, source.file, source.project, source.disabled ? 'Off' : null].filter(Boolean).join(' · '))
  return <Row
    testId={`mcp-found-${server.name}`}
    title={server.name}
    lead={<div style={{ display: 'flex', paddingRight: 4 }}><AgentTile name={first?.agent ?? server.name} kind={first?.provider ?? undefined} size={32} /></div>}
    description={<div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, width: '100%' }}>
      {lines.map((line, index) => <Label key={`${index}:${line}`} color={t.textSecondary} size={13} lineHeight={19.5} truncate>{line}</Label>)}
      {action.label === 'Unsupported' && <Label color={t.textTertiary} size={13} lineHeight={19.5}>{unsupportedWhy(server.unsupported)}</Label>}
    </div>}
  >
    <Button testId={`mcp-found-add-${server.name}`} size="sm" disabled={action.disabled} onClick={onAdd}>{action.label}</Button>
  </Row>
}
