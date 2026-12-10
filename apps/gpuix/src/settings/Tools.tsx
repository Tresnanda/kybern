// Settings → Tools (the tab id stays `integrations`). On a daemon with the MCP gateway: one row with its switch on top; off, the page is the
// Integrations page it always was; on, "Servers" and "Found in your agents" (servers the harness configs name, each with Add), laid out
// like System Settings' inset lists. A server row is its tile, its name and one line of status; Sign in when it needs one, and its
// switch. The row itself opens the server's sheet (`mcp/ServerDialog.tsx`), which holds everything else: the form, sign-out, how its
// process runs, sharing and Remove. Servers waiting for a sign-in lead the list.
import { useEffect, useState, type ReactNode } from 'react'
import { asError } from '../../../../packages/kybern-client/src/problem.ts'
import type { McpFoundServer, McpServer, McpServerEntry, McpServersListResult } from '../../../../packages/kybern-client/src/types.ts'
import { AgentTile } from '../kit/AgentTile.tsx'
import { Button } from '../kit/Button.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { ProblemRow } from '../kit/Problem.tsx'
import { Switch } from '../kit/Switch.tsx'
import { clearFocusedServer, useFocusedServer } from '../mcp/focus.ts'
import { draftFromFound, draftFromServer, emptyDraft, foundAction, foundAgents, foundFiles, FOUND_SHOWN, isFull, keepStatuses, MCP_GATEWAY_FEATURE, needsSignIn, sortFound, sortServers, statusLabel, statusTone, unsupportedWhy, type ServerDraft } from '../mcp/model.ts'
import { ServerDialog } from '../mcp/ServerDialog.tsx'
import { SignInPanel } from '../mcp/SignInPanel.tsx'
import { forgetSignIn, onSignedIn, signInTo, usePendingSignIn } from '../mcp/signIn.ts'
import { N } from '../nav/glyphs.ts'
import { Tip } from '../nav/overlay.tsx'
import { useControls } from '../kit/controls.ts'
import { settingsCardStyle, useGlass } from '../platform/glass.ts'
import { describe } from '../problems/describe.ts'
import { ProblemLine } from '../problems/Line.tsx'
import { problemProps } from '../problems/props.ts'
import { toastProblem } from '../problems/toast.ts'
import { getClient, requireClient, useApp } from '../state.ts'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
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
    <SwitchGroup footnote="One list of servers for every agent. Agents never see the sign-ins.">
      <Row title="MCP gateway" testId="mcp-gateway-row">
        <Switch aria-label="MCP gateway" testId="mcp-gateway-switch" checked={on} onCheckedChange={toggle} />
      </Row>
    </SwitchGroup>
    {on ? <Gateway /> : <Integrations />}
  </>
}

/** One settings card with no title above it, and a footnote under it lined up with the row's text. */
function SwitchGroup({ footnote, children }: { footnote: string; children: ReactNode }) {
  const t = useTheme()
  const g = useGlass()
  return <PageBlock>
    <div style={{ display: 'flex', flexDirection: 'column', ...settingsCardStyle(t, g) }}><GlassEdge radius={12} color={g.highlight} />{children}</div>
    <div style={{ display: 'flex', paddingLeft: 18, paddingRight: 18, paddingTop: 8, marginBottom: 30 }}><Label color={t.textSecondary} size={12} lineHeight={17}>{footnote}</Label></div>
  </PageBlock>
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

/** The sheet: a new server, a found one to add, or a saved one (`entry`). */
interface Editing { draft: ServerDraft; dropped?: readonly string[]; name?: string }

function Gateway() {
  const t = useTheme()
  const servers = useServerList()
  const found = useResource('mcp.found', {})
  const [editing, setEditing] = useState<Editing | null>(null)
  const [allFound, setAllFound] = useState(false)
  const entries = servers.list?.servers ?? []
  const names = entries.map((entry) => entry.name)
  const full = isFull(names.length)
  const changed = (next: McpServersListResult) => { servers.adopt(next); servers.refresh(); found.refresh() }
  const actions: ServerActions = {
    save: async (entry, patch) => {
      const server: McpServer = { ...entry.server, ...patch }
      servers.patch(entry.name, { server })
      try { changed(await requireClient().call('mcp.servers.save', { name: entry.name, server })) }
      catch (error) { toastProblem(error, { action: `save ${entry.name}` }); servers.refresh() }
    },
    remove: async (name) => {
      try { changed(await requireClient().call('mcp.servers.remove', { name })); setEditing(null) }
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
    open: (entry) => setEditing({ draft: draftFromServer(entry.name, entry.server), name: entry.name }),
  }
  const add = <Button testId="mcp-add-server" variant="ghost" size="sm" icon={N.plus} disabled={!servers.list || full} onClick={() => setEditing({ draft: emptyDraft() })}>Add server</Button>
  const foundServers = sortFound(found.data?.servers ?? [])
  const shownFound = allFound ? foundServers : foundServers.slice(0, FOUND_SHOWN)
  const sheetEntry = editing?.name ? entries.find((entry) => entry.name === editing.name) ?? null : null
  return <>
    <Section id="mcp-servers" title="Servers" accessory={add}>
      {servers.error && !servers.list ? <div key="error" style={{ display: 'flex', flexDirection: 'column', padding: 12 }}><ProblemLine error={servers.error} action="read your MCP servers" retry={servers.refresh} testId="mcp-servers-problem" /></div>
        : !servers.list ? <Row key="loading" title="" description={<Label color={t.textSecondary} size={13} lineHeight={18}>Reading servers…</Label>} />
        : !entries.length ? <Row key="empty" title="No servers yet" description={<Label color={t.textSecondary} size={13} lineHeight={18}>{foundServers.some((server) => !server.added) ? 'Add one, or add one your agents already use.' : 'Add a server your agents can use.'}</Label>} />
        : sortServers(entries).map((entry) => <ServerRow key={entry.name} entry={entry} actions={actions} />)}
    </Section>
    {foundServers.length > 0 && <Section title="Found in your agents">
      {[
        ...shownFound.map((server) => <FoundRow key={`found:${server.name}`} server={server} full={full} onAdd={() => setEditing({ draft: draftFromFound(server), dropped: server.dropped ?? [] })} />),
        ...(foundServers.length > FOUND_SHOWN ? [<ShowAll key="found:all" open={allFound} hidden={foundServers.length - FOUND_SHOWN} onToggle={() => setAllFound(!allFound)} />] : []),
      ]}
    </Section>}
    {editing && <ServerDialog
      initial={editing.draft}
      entry={sheetEntry}
      dropped={editing.dropped}
      taken={names.filter((name) => name !== editing.draft.previousName)}
      onClose={() => setEditing(null)}
      onSaved={(next) => { setEditing(null); changed(next) }}
      onSignOut={(name) => actions.signOut(name)}
      onRemove={(name) => actions.remove(name)}
    />}
  </>
}

interface ServerActions {
  save: (entry: McpServerEntry, patch: Partial<McpServer>) => Promise<void>
  remove: (name: string) => Promise<void>
  signOut: (name: string) => Promise<void>
  check: (name: string, quiet?: boolean) => Promise<void>
  open: (entry: McpServerEntry) => void
}

/**
 * A list row that opens something: the pressable part (tile and text) fills the row up to its trailing controls, which stay siblings so
 * their clicks never open it. The hover fill is inset 4 from the card, radius 8 (the card's 12 less the inset).
 */
function ListRow({ lead, title, subtitle, trailing, onOpen, openLabel, testId, lit = false, below }: { lead: ReactNode; title: string; subtitle: ReactNode; trailing?: ReactNode; onOpen?: () => void; openLabel?: string; testId?: string; lit?: boolean; below?: ReactNode }) {
  const t = useTheme()
  const c = useControls()
  const text = <>
    {lead}
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
      <Label color={t.text} size={14} lineHeight={20} weight={500} truncate>{title}</Label>
      {subtitle}
    </div>
  </>
  return <div testId={testId} style={{ display: 'flex', flexDirection: 'column', padding: 4, minWidth: 0 }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 12, minHeight: 52, paddingLeft: 14, paddingRight: 14, borderRadius: 8, ...(lit ? { backgroundColor: c.optionSelected } : {}), ...(onOpen ? { hover: { backgroundColor: t.hover } } : {}) }}>
      {onOpen
        ? <div testId={testId ? `${testId}-open` : undefined} role="button" tabIndex={0} aria-label={openLabel} onClick={onOpen} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onOpen() }} style={{ display: 'flex', alignItems: 'center', gap: 12, flexGrow: 1, flexShrink: 1, minWidth: 0, alignSelf: 'stretch', cursor: 'pointer', borderRadius: 8, focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } }}>{text}</div>
        : <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>{text}</div>}
      {trailing && <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>{trailing}</div>}
    </div>
    {below}
  </div>
}

function Subtitle({ children, color }: { children: string; color?: string }) {
  const t = useTheme()
  return <Label color={color ?? t.textSecondary} size={13} lineHeight={18} truncate>{children}</Label>
}

/** A panel under a row, lined up with the row's text (inset 4 + 14 + the 28 tile + 12). */
function Inset({ children }: { children: ReactNode }) {
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 54, paddingRight: 14, paddingTop: 2, paddingBottom: 10, minWidth: 0 }}>{children}</div>
}

function ServerRow({ entry, actions }: { entry: McpServerEntry; actions: ServerActions }) {
  const t = useTheme()
  const sign = usePendingSignIn(entry.name)
  const focused = useFocusedServer()
  const [lit, setLit] = useState(false)
  const { name, server } = entry
  const waiting = sign?.phase === 'waiting'
  // While the browser is open, look again every 3 s so the row turns Connected without waiting for the page's next check.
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
  const tone = statusTone(entry.status)
  const status = sign ? (sign.phase === 'starting' ? 'Opening the sign-in page…' : 'Waiting for your browser…') : statusLabel(entry)
  const color = sign ? t.textSecondary : tone === 'danger' ? t.red : tone === 'warning' ? t.warning : t.textSecondary
  return <ListRow
    testId={`mcp-server-${name}`}
    lit={lit}
    lead={<AgentTile name={name} size={28} />}
    title={name}
    subtitle={<Subtitle color={color}>{status}</Subtitle>}
    onOpen={() => actions.open(entry)}
    openLabel={`Show ${name}`}
    trailing={<>
      {needsSignIn(entry) && !sign && <Button testId={`mcp-server-sign-in-${name}`} size="sm" onClick={() => void signInTo(name)}>Sign in</Button>}
      <Switch aria-label={`Use ${name}`} testId={`mcp-server-enabled-${name}`} checked={server.enabled !== false} onCheckedChange={(enabled) => void actions.save(entry, { enabled })} />
    </>}
    below={problem || sign ? <Inset>
      {problem && <ProblemRow flush {...problemProps(describe({ data: { problem } }, { action: `start ${name}` }), { retry: () => void actions.check(name) }, `mcp-server-problem-${name}`)} />}
      {sign && <SignInPanel sign={sign} testId={`mcp-server-sign-in-panel-${name}`} />}
    </Inset> : undefined}
  />
}

/** A server an agent's own config names: the agent's mark, which agents, and Add (Added once it is in the list). */
function FoundRow({ server, full, onAdd }: { server: McpFoundServer; full: boolean; onAdd: () => void }) {
  const t = useTheme()
  const first = server.sources[0]
  const action = foundAction(server, full)
  const unsupported = action.label === 'Unsupported'
  const agents = foundAgents(server)
  return <ListRow
    testId={`mcp-found-${server.name}`}
    lead={<div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28, flexShrink: 0 }}>{first?.provider ? <ProviderMark kind={first.provider} size={18} /> : <AgentTile name={first?.agent ?? server.name} size={20} />}</div>}
    title={server.name}
    subtitle={<Tip label={foundFiles(server)} side="bottom" size={18}><div style={{ display: 'flex', minWidth: 0 }}><Subtitle>{unsupported ? `${agents} · ${unsupportedWhy(server.unsupported)}` : agents}</Subtitle></div></Tip>}
    trailing={unsupported ? undefined : <Button testId={`mcp-found-add-${server.name}`} size="sm" disabled={action.disabled} onClick={onAdd}>{action.label}</Button>}
  />
}

function ShowAll({ open, hidden, onToggle }: { open: boolean; hidden: number; onToggle: () => void }) {
  return <div style={{ display: 'flex', paddingLeft: 50, paddingTop: 6, paddingBottom: 6 }}>
    <Button testId="mcp-found-show-all" variant="ghost" size="sm" onClick={onToggle}>{open ? 'Show less' : `Show ${hidden} more`}</Button>
  </div>
}
