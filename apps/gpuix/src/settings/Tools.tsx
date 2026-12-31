// Settings → Tools (the tab id stays `integrations`), design `mcp-gateway` D21–D23. On a daemon with the MCP gateway: the gateway's
// switch on top; off, the page is the Integrations page it always was. On: a search field and Add custom, then borderless
// two-column grids under their headings: your servers (tile, name, one line, Sign in when needed, the switch; the row opens the
// server's sheet), servers found in your agents' configs and the catalog of services (each row adds it). One column when the
// pane is narrow; the search filters all three. With the switch on, Codex's own connectors stay at the bottom (D19). With more
// than one machine, a chip in the heading picks whose tools the page manages (`mcp/machine.ts`): every call, sheet, sign-in and
// the Codex connectors then go to that machine's daemon; one without the gateway asks for an update.
import { createPortal, type PublicInstance } from '@gpuix/react'
import { useContext, useEffect, useState, type ReactNode } from 'react'
import { asError } from '../../../../packages/kybern-client/src/problem.ts'
import type { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import { OfflineError } from '../../../../packages/kybern-client/src/machines.ts'
import type { MachineId, McpFoundServer, McpPeerServerEntry, McpServer, McpServerEntry, McpServersListResult, Settings } from '../../../../packages/kybern-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { ProblemRow } from '../kit/Problem.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { Switch } from '../kit/Switch.tsx'
import { useControls } from '../kit/controls.ts'
import { Icon } from '../icons.tsx'
import { CATALOG, catalogEntryOf, catalogLeft, catalogName, catalogServer, matchesSearch, shownName, type CatalogEntry } from '../mcp/catalog.ts'
import { clearFocusedServer, useFocusedServer } from '../mcp/focus.ts'
import { draftFromFound, draftFromServer, foundAction, foundAgents, foundFiles, isFull, keepStatuses, MCP_GATEWAY_FEATURE, needsSignIn, sortFound, sortServers, statusLabel, statusTone, unsupportedWhy, type ServerDraft } from '../mcp/model.ts'
import { peerLine, peerTransport } from '../mcp/choices.ts'
import { featuresOfMachine, pickToolsMachine, toolsClient, toolsMachineOf, toolsMachineOptions, toolsSupport, ToolsMachine, usePickedToolsMachine, useToolsMachine } from '../mcp/machine.ts'
import { PeerServerSheet } from '../mcp/PeerServerSheet.tsx'
import { ServerDialog } from '../mcp/ServerDialog.tsx'
import { ServerTile } from '../mcp/ServerTile.tsx'
import { forgetSignIn, onSignedIn, pendingSignIn, signInFinished, signInTo, usePendingSignIn } from '../mcp/signIn.ts'
import { TokenDialog } from '../mcp/TokenDialog.tsx'
import { AddServer } from '../mcp/AddServer.tsx'
import { N } from '../nav/glyphs.ts'
import { Tip } from '../nav/overlay.tsx'
import { settingsCardStyle, useGlass } from '../platform/glass.ts'
import { machineHub, useMachines } from '../machines/index.ts'
import { useMachineLive } from '../machines/away.ts'
import { isUpdating } from '../../../../packages/kybern-client/src/updateRun.ts'
import { retryMachineUpdate, useUpdateRun } from '../machines/network.ts'
import { describe, machineNameOf } from '../problems/describe.ts'
import { ProblemLine } from '../problems/Line.tsx'
import { problemProps } from '../problems/props.ts'
import { toastProblem } from '../problems/toast.ts'
import { getClient, useApp } from '../state.ts'
import { useBoxWidth } from '../usage/useBoxWidth.ts'
import { Label, useTheme } from '../ui.tsx'
import { SettingsLayer } from './anchor.ts'
import { PageBlock, Row, SectionHeading, Select } from './controls.tsx'
import { Integrations } from './Integrations.tsx'
import { useResource } from './resource.ts'
import { latestSettings, updateSettings, useSettings } from './store.ts'

/** Whether the connected daemon has the gateway (re-read on reconnection). */
export function useGatewaySupported(): boolean {
  const status = useApp((s) => s.status)
  return status === 'open' && !!getClient()?.info?.features?.includes(MCP_GATEWAY_FEATURE)
}

/** The heading's machine chip: which machine's tools the page manages. Only with more than one machine. */
export function ToolsHeaderAction() {
  const rows = useMachines()
  const options = toolsMachineOptions(rows)
  const machine = toolsMachineOf(usePickedToolsMachine(), rows)
  if (!options) return null
  const value = machine ?? options[0]!.value
  return <Select compact testId="mcp-machine" label="Machine" value={value} options={options} onChange={(id) => pickToolsMachine(id)} />
}

export function Tools() {
  const rows = useMachines()
  const machine = toolsMachineOf(usePickedToolsMachine(), rows)
  const row = machine ? rows.find((item) => item.machineId === machine) : undefined
  return <ToolsMachine.Provider value={machine}>
    {machine && row ? <ElsewhereTools key={machine} machineId={machine} name={row.name} offline={row.offline} /> : <HereTools />}
  </ToolsMachine.Provider>
}

/** This window's daemon: its settings come from the page's own store. */
function HereTools() {
  const { settings } = useSettings()
  const supported = useGatewaySupported()
  if (!settings) return null
  if (!supported) return <Integrations />
  const toggle = (enabled: boolean) => void updateSettings({ mcp_gateway: { ...latestSettings()!.mcp_gateway, enabled } })
  return <Page on={!!settings.mcp_gateway?.enabled} toggle={toggle} />
}

/**
 * Another machine's daemon, through the machine set: its own settings document, followed through `settings.changed` and
 * written back with the document it was read as (the gateway's switch is per machine, never shared).
 */
function ElsewhereTools({ machineId, name, offline }: { machineId: MachineId; name: string; offline: boolean }) {
  const support = offline ? 'unknown' : toolsSupport(featuresOfMachine(machineId))
  const [settings, setShown] = useState<Settings | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [generation, setGeneration] = useState(0)
  useEffect(() => {
    if (offline || support === 'update') return
    let live = true
    let handle: KybernClient
    try { handle = machineHub().set.handleFor(machineId) } catch (e) { setError(asError(e)); return }
    const off = handle.onNotification('settings.changed', (params) => {
      const next = (params as { settings?: Settings })?.settings
      if (live && next) setShown(next)
    })
    try {
      void toolsClient(machineId).call('settings.get', {}).then((next) => { if (live) { setShown(next); setError(null) } }, (e) => { if (live) setError(asError(e)) })
    } catch (e) { setError(asError(e)) }
    return () => { live = false; off() }
  }, [machineId, offline, support, generation])
  if (offline) return <MachineProblem><ProblemLine error={new OfflineError(machineId, false, `${name} is offline. Try again when it reconnects.`)} action={`manage the tools on ${name}`} machine={name} testId="mcp-machine-offline" /></MachineProblem>
  if (support === 'update') return <UpdateNeeded machineId={machineId} name={name} />
  if (error && !settings) return <MachineProblem><ProblemLine error={error} action={`read the tools on ${name}`} machine={name} retry={() => setGeneration((value) => value + 1)} testId="mcp-machine-problem" /></MachineProblem>
  if (!settings) return null
  const toggle = async (enabled: boolean) => {
    setShown((shown) => shown && { ...shown, mcp_gateway: { ...shown.mcp_gateway, enabled } })
    try {
      const client = toolsClient(machineId)
      const base = await client.call('settings.get', {})
      setShown(await client.call('settings.update', { settings: { ...base, mcp_gateway: { ...base.mcp_gateway, enabled } }, base }))
    } catch (e) {
      toastProblem(e, { action: `turn ${enabled ? 'on' : 'off'} the MCP gateway on ${name}`, machine: name })
      setGeneration((value) => value + 1)
    }
  }
  return <Page on={!!settings.mcp_gateway?.enabled} toggle={(enabled) => void toggle(enabled)} machineId={machineId} />
}

/** The switch card, then the gateway's page when it is on or the Integrations page it always was. */
function Page({ on, toggle, machineId }: { on: boolean; toggle: (enabled: boolean) => void; machineId?: MachineId }) {
  const t = useTheme()
  const g = useGlass()
  return <>
    <PageBlock>
      <div style={{ display: 'flex', flexDirection: 'column', marginBottom: 28, ...settingsCardStyle(t, g) }}><GlassEdge radius={12} color={g.highlight} />
        <Row title="MCP gateway" description="One list of servers for every agent. Agents never see your sign-ins." testId="mcp-gateway-row">
          <Switch aria-label="MCP gateway" testId="mcp-gateway-switch" checked={on} onCheckedChange={toggle} />
        </Row>
      </div>
    </PageBlock>
    {on ? <Gateway /> : <Integrations machineId={machineId} />}
  </>
}

function MachineProblem({ children }: { children: ReactNode }) {
  return <PageBlock><div style={{ display: 'flex', flexDirection: 'column', marginBottom: 32 }}>{children}</div></PageBlock>
}

/** A machine whose Kybern has no gateway: the shared words for it, with Update running on that machine. */
function UpdateNeeded({ machineId, name }: { machineId: MachineId; name: string }) {
  const runs = useUpdateRun()
  const run = runs[machineId]
  const updating = !!run && isUpdating(run)
  const version = machineHub().set.connection(machineId)?.info?.version
  // The daemon answers, but lists no gateway in `daemon.info.features`: worded as the daemon's own `update_needed` problem.
  const missing = Object.assign(new Error(`${name} runs ${version ? `Kybern ${version}` : 'an older Kybern'}, which has no MCP gateway.`), {
    data: { problem: { kind: 'update_needed', detail: `daemon.info.features of ${name} (${version ?? 'unknown version'}) lacks ${MCP_GATEWAY_FEATURE}` } },
  })
  const view = describe(missing, { action: `manage ${name}’s tools`, machine: name })
  const props = problemProps(view, {}, 'mcp-machine-update')
  const update = () => void retryMachineUpdate(machineId).catch((e) => toastProblem(e, { action: `update ${name}`, machine: name }))
  return <MachineProblem><ProblemRow {...props} primary={{ label: 'Update', onClick: update, busy: updating, testId: 'mcp-machine-update-run' }} /></MachineProblem>
}

/** The picked machine's list, checked when the page opens, whenever its settings change and every 10 s while it stays open. */
function useServerList(machine: MachineId | undefined) {
  const status = useApp((s) => s.status)
  const live = useMachineLive(machine)
  const [list, setList] = useState<McpServersListResult | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [generation, setGeneration] = useState(0)
  useEffect(() => {
    if (status !== 'open' || !live) return
    let client: KybernClient
    try { client = toolsClient(machine) } catch (e) { setError(asError(e)); return }
    let alive = true
    const read = () => client.call('mcp.servers.list', { probe: true }).then((next) => { if (alive) { setList(next); setError(null) } }, (e) => { if (alive) setError(asError(e)) })
    void read()
    const timer = setInterval(() => void read(), 10_000)
    const off = onSignedIn((_server, machineId) => { if (machineId === machine) void read() })
    // The servers live in the settings document: another surface or machine that changes them says so.
    const offChanged = (machine ? machineHub().set.handleFor(machine) : client).onNotification('settings.changed', () => { if (alive) void read() })
    return () => { alive = false; clearInterval(timer); off(); offChanged() }
  }, [status, live, machine, generation])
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

/** Two columns from this content width (a row with Sign in and its switch keeps room for its line); one below it. */
const TWO_COLUMNS = 600
/** `PageBlock`'s side padding, which the measured block includes. */
const BLOCK_PADDING = 80

function Gateway() {
  const t = useTheme()
  const machine = useToolsMachine()
  const where = machine ? { machine: machineNameOf(machine) ?? '' } : {}
  const client = () => toolsClient(machine)
  const servers = useServerList(machine)
  const found = useResource('mcp.found', {}, true, machine)
  const layer = useContext(SettingsLayer)
  const [editing, setEditing] = useState<Editing | null>(null)
  const [pasting, setPasting] = useState(false)
  const [token, setToken] = useState<CatalogEntry | null>(null)
  const [shared, setShared] = useState<McpPeerServerEntry | null>(null)
  const [adding, setAdding] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [toolbar, width] = useBoxWidth()
  const columns = width && width - BLOCK_PADDING < TWO_COLUMNS ? 1 : 2
  const entries = servers.list?.servers ?? []
  const names = entries.map((entry) => entry.name)
  const full = isFull(names.length)
  const changed = (next: McpServersListResult) => { servers.adopt(next); servers.refresh(); found.refresh() }
  const actions: ServerActions = {
    save: async (entry, patch) => {
      const server: McpServer = { ...entry.server, ...patch }
      servers.patch(entry.name, { server })
      try { changed(await client().call('mcp.servers.save', { name: entry.name, server })) }
      catch (error) { toastProblem(error, { action: `save ${entry.name}`, ...where }); servers.refresh() }
    },
    remove: async (name) => {
      try { changed(await client().call('mcp.servers.remove', { name })); setEditing(null) }
      catch (error) { toastProblem(error, { action: `remove ${name}`, ...where }) }
    },
    signOut: async (name) => {
      try { changed(await client().call('mcp.signout', { name })) }
      catch (error) { toastProblem(error, { action: `sign out of ${name}`, ...where }) }
    },
    check: async (name, quiet = false) => {
      try {
        const entry = await client().call('mcp.check', { name })
        servers.patch(name, entry)
        const sign = pendingSignIn(name, machine)
        if (sign && signInFinished(sign, entry)) forgetSignIn(name, machine)
      } catch (error) { if (!quiet) toastProblem(error, { action: `check ${name}`, ...where }) }
    },
    open: (entry) => setEditing({ draft: draftFromServer(entry.name, entry.server), name: entry.name }),
  }
  /** A catalog service: saved under its id, then signed in to when it uses OAuth. GitHub asks for a token first. */
  const addService = async (entry: CatalogEntry, pasted?: string) => {
    if (entry.auth === 'token' && !pasted) { setToken(entry); return }
    if (adding || full) return
    const name = catalogName(entry, names)
    setAdding(entry.id)
    try {
      changed(await client().call('mcp.servers.save', { name, server: catalogServer(entry, pasted) }))
      setToken(null)
      if (entry.auth === 'oauth') void signInTo(name, machine)
    } catch (error) {
      if (pasted) throw error
      toastProblem(error, { action: `add ${entry.name}`, ...where })
    } finally { setAdding(null) }
  }
  /** Pasted servers are in the list: one at an address that asks for a sign-in opens it, as a catalog service does. */
  const added = (next: McpServersListResult, names: string[]) => {
    setPasting(false); changed(next)
    for (const name of names) if (next.servers.find((entry) => entry.name === name)?.server.transport.type === 'http')
      void client().call('mcp.check', { name }).then((entry) => { servers.patch(name, entry); if (needsSignIn(entry)) void signInTo(name, machine) }, () => { /* its row says what is wrong */ })
  }
  const yours = sortServers(entries).filter((entry) => {
    const service = catalogEntryOf(entry)
    const transport = entry.server.transport
    return matchesSearch(query, entry.name, service?.name, service?.description, transport.type === 'http' ? transport.url : [transport.command, ...(transport.args ?? [])].join(' '))
  })
  // Other machines' servers, by name then machine; the host owns each, so its row has no switch.
  const theirs = [...(servers.list?.peers ?? [])]
    .sort((a, b) => a.server.name.localeCompare(b.server.name) || a.machine_name.localeCompare(b.machine_name))
    .filter((peer) => matchesSearch(query, peer.server.name, peer.machine_name, catalogEntryOf({ name: peer.server.name, server: { transport: { type: 'http', url: '' } } })?.name))
  const foundServers = sortFound((found.data?.servers ?? []).filter((server) => !server.added))
    .filter((server) => matchesSearch(query, server.name, foundAgents(server), server.transport?.type === 'http' ? server.transport.url : server.transport?.command))
  const services = (servers.list ? catalogLeft(entries) : [...CATALOG]).filter((entry) => matchesSearch(query, entry.name, entry.description, entry.url))
  const sheetEntry = editing?.name ? entries.find((entry) => entry.name === editing.name) ?? null : null
  const nothing = !!query && !yours.length && !theirs.length && !foundServers.length && !services.length
  const sharedNow = shared ? servers.list?.peers?.find((peer) => peer.machine_id === shared.machine_id && peer.server.name === shared.server.name) ?? shared : null
  return <>
    <PageBlock blockRef={toolbar}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 32 }}>
        <div style={{ display: 'flex', flexGrow: 1, flexShrink: 1, minWidth: 0 }}><SearchField testId="mcp-search" label="Search tools" placeholder="Search tools" value={query} onChange={setQuery} width="100%" /></div>
        <Button testId="mcp-add-server" icon={N.plus} disabled={!servers.list || full} onClick={() => setPasting(true)}>Add server</Button>
      </div>
    </PageBlock>
    {servers.error && !servers.list && <PageBlock><div style={{ display: 'flex', flexDirection: 'column', marginBottom: 32 }}><ProblemLine error={servers.error} action="read your MCP servers" retry={servers.refresh} {...where} testId="mcp-servers-problem" /></div></PageBlock>}
    {yours.length > 0 && <>
      <SectionHeading id="mcp-servers" title="Your servers" />
      <Grid id="yours" columns={columns}>{yours.map((entry) => <ServerRow key={entry.name} entry={entry} actions={actions} />)}</Grid>
    </>}
    {theirs.length > 0 && <>
      <SectionHeading title="From your other machines" />
      <Grid id="theirs" columns={columns}>{theirs.map((peer) => <PeerRow key={`${peer.machine_id}:${peer.server.name}`} peer={peer} onOpen={() => setShared(peer)} />)}</Grid>
    </>}
    {foundServers.length > 0 && <>
      <SectionHeading title="Found in your agents" />
      <Grid id="found" columns={columns}>{foundServers.map((server) => <FoundRow key={server.name} server={server} full={full} onAdd={() => setEditing({ draft: draftFromFound(server), dropped: server.dropped ?? [] })} />)}</Grid>
    </>}
    {services.length > 0 && <>
      <SectionHeading title="Services" />
      <Grid id="services" columns={columns}>{services.map((entry) => <ServiceRow key={entry.id} entry={entry} busy={adding === entry.id} disabled={full || !servers.list || (!!adding && adding !== entry.id)} onAdd={() => void addService(entry)} />)}</Grid>
    </>}
    {nothing && <PageBlock><div testId="mcp-search-empty" style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 10, paddingTop: 8, paddingBottom: 32 }}>
      <Label color={t.textSecondary} size={14} lineHeight={21}>{`No tools match “${query.trim()}”.`}</Label>
      <Button testId="mcp-search-clear" variant="secondary" size="sm" onClick={() => setQuery('')}>Clear search</Button>
    </div></PageBlock>}
    {!query.trim() && <CodexConnectors machineId={machine} />}
    {sheets(layer, <>{editing && <ServerDialog
      initial={editing.draft}
      entry={sheetEntry}
      dropped={editing.dropped}
      taken={names.filter((name) => name !== editing.draft.previousName)}
      onClose={() => setEditing(null)}
      onSaved={(next) => { setEditing(null); changed(next) }}
      onSignOut={(name) => actions.signOut(name)}
      onRemove={(name) => actions.remove(name)}
      onCheck={(name) => actions.check(name)}
      onAccountsChanged={changed}
    />}
    {pasting && <AddServer taken={names} onClose={() => setPasting(false)} onAdded={added} />}
    {sharedNow && <PeerServerSheet peer={sharedNow} onClose={() => setShared(null)} />}
    {token && <TokenDialog entry={token} onClose={() => setToken(null)} onSave={(value) => addService(token, value)} />}</>)}
  </>
}

/** The sheets open beside the page's list, not in it: a field focused in a row of the list scrolls the page to that row. */
const sheets = (layer: PublicInstance | null, content: ReactNode) => (layer ? createPortal(content, layer) : content)

interface ServerActions {
  save: (entry: McpServerEntry, patch: Partial<McpServer>) => Promise<void>
  remove: (name: string) => Promise<void>
  signOut: (name: string) => Promise<void>
  check: (name: string, quiet?: boolean) => Promise<void>
  open: (entry: McpServerEntry) => void
}

/**
 * A borderless grid of rows, `columns` wide, one settings block per line of the grid so the page's virtual list keeps small
 * items. A short last line keeps its cells the width of the others. Rows bleed 10 into the margin, so their tiles line up
 * with the headings while their hover fill has room.
 */
function Grid({ id, columns, children }: { id: string; columns: number; children: ReactNode[] }) {
  const lines: ReactNode[][] = []
  for (let i = 0; i < children.length; i += columns) lines.push(children.slice(i, i + columns))
  return <>{lines.map((cells, line) => {
    const last = line === lines.length - 1
    return <PageBlock key={`${id}:${line}`}><div style={{ display: 'flex', gap: 16, marginLeft: -8, marginRight: -8, paddingBottom: last ? 36 : 4 }}>
      {cells.map((cell, i) => <div key={i} style={{ display: 'flex', flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }}>{cell}</div>)}
      {Array.from({ length: columns - cells.length }, (_, i) => <div key={`gap${i}`} style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }} />)}
    </div></PageBlock>
  })}</>
}

/**
 * One grid cell: the tile, the name and one line, then trailing controls. The pressable part fills the cell up to the trailing
 * controls, which stay siblings so their clicks never open it; without trailing controls the whole cell is the button and `mark`
 * (the "+") sits at its end.
 */
function Cell({ tile, title, line, trailing, mark, onPress, pressLabel, testId, lit = false, tip, disabled = false }: {
  tile: ReactNode
  title: string
  line: ReactNode
  trailing?: ReactNode
  mark?: ReactNode
  onPress?: () => void
  pressLabel?: string
  testId?: string
  lit?: boolean
  /** A tooltip over the line (where a found server's config is). */
  tip?: string
  disabled?: boolean
}) {
  const t = useTheme()
  const c = useControls()
  const lineNode = tip ? <Tip label={tip} side="bottom" size={18}><div style={{ display: 'flex', minWidth: 0 }}>{line}</div></Tip> : line
  const body = <>
    {tile}
    <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
      <Label color={t.text} size={14} lineHeight={20} weight={500} truncate>{title}</Label>
      {lineNode}
    </div>
    {mark}
  </>
  const pressable = !!onPress && !disabled
  return <div testId={testId} style={{ display: 'flex', alignItems: 'center', gap: 12, flexGrow: 1, minWidth: 0, minHeight: 60, paddingLeft: 8, paddingRight: 8, borderRadius: 12, ...(lit ? { backgroundColor: c.optionSelected } : {}), ...(pressable ? { hover: { backgroundColor: t.hover } } : {}) }}>
    {onPress
      ? <div testId={testId ? `${testId}-open` : undefined} role="button" tabIndex={disabled ? -1 : 0} aria-label={pressLabel} aria-disabled={disabled || undefined} onClick={() => { if (pressable) onPress() }} onKeyDown={(e) => { if (pressable && (e.key === 'enter' || e.key === 'space')) onPress() }} style={{ display: 'flex', alignItems: 'center', gap: 12, flexGrow: 1, flexShrink: 1, minWidth: 0, alignSelf: 'stretch', cursor: pressable ? 'pointer' : 'default', opacity: disabled ? 0.55 : 1, borderRadius: 12, focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } }}>{body}</div>
      : <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>{body}</div>}
    {trailing && <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>{trailing}</div>}
  </div>
}

function Line({ children, color }: { children: string; color?: string }) {
  const t = useTheme()
  return <Label color={color ?? t.textSecondary} size={13} lineHeight={18} truncate>{children}</Label>
}

/** The "+" at the end of a row that adds. */
function Plus({ busy = false }: { busy?: boolean }) {
  const t = useTheme()
  return <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28, flexShrink: 0 }}>
    <Icon source={N.plus} size={16} color={busy ? t.textTertiary : t.textSecondary} />
  </div>
}

function ServerRow({ entry, actions }: { entry: McpServerEntry; actions: ServerActions }) {
  const t = useTheme()
  const machine = useToolsMachine()
  const sign = usePendingSignIn(entry.name, machine)
  const focused = useFocusedServer()
  const [lit, setLit] = useState(false)
  const { name, server } = entry
  const waiting = sign?.phase === 'waiting'
  // While the browser is open, look again every 3 s so the row turns signed in without waiting for the page's next check.
  useEffect(() => {
    if (!waiting) return
    const timer = setInterval(() => void actions.check(name, true), 3000)
    return () => clearInterval(timer)
  }, [waiting, name])
  const accounts = entry.server.accounts?.length ?? 0
  useEffect(() => { if (sign && signInFinished(sign, entry)) forgetSignIn(name, machine) }, [entry.signed_in, accounts, name, !!sign])
  // "Open Settings" on this server's problem: light the row once.
  useEffect(() => {
    if (focused !== name) return
    clearFocusedServer(); setLit(true)
    const timer = setTimeout(() => setLit(false), 1200)
    return () => clearTimeout(timer)
  }, [focused, name])
  const service = catalogEntryOf(entry)
  const tone = statusTone(entry.status)
  // One line: what is happening while a sign-in runs, what needs the reader, else what the server does.
  const line = sign ? (sign.phase === 'starting' ? 'Opening the sign-in page…' : 'Waiting for your browser…')
    : needsSignIn(entry) || entry.status === 'failed' ? statusLabel(entry)
    : service?.description ?? statusLabel(entry)
  const color = sign ? t.textSecondary : tone === 'danger' ? t.red : tone === 'warning' ? t.warning : t.textSecondary
  const title = shownName(entry)
  return <Cell
    testId={`mcp-server-${name}`}
    lit={lit}
    tile={<ServerTile name={name} transport={server.transport} listed signedIn={!!entry.signed_in} />}
    title={title}
    line={<Line color={color}>{line}</Line>}
    onPress={() => actions.open(entry)}
    pressLabel={`Show ${title}`}
    trailing={<>
      {needsSignIn(entry) && !sign && <Button testId={`mcp-server-sign-in-${name}`} size="sm" onClick={() => void signInTo(name, machine)}>Sign in</Button>}
      <Switch aria-label={`Use ${title}`} testId={`mcp-server-enabled-${name}`} checked={server.enabled !== false} onCheckedChange={(enabled) => void actions.save(entry, { enabled })} />
    </>}
  />
}

/** A server another machine shares: its mark, the machine and its state, and no switch (that machine owns it). */
function PeerRow({ peer, onOpen }: { peer: McpPeerServerEntry; onOpen: () => void }) {
  const t = useTheme()
  const transport = peerTransport(peer.server.transport)
  const warn = peer.online && peer.server.status === 'needs_sign_in'
  const color = warn ? t.warning : peer.online && peer.server.status === 'failed' ? t.red : t.textSecondary
  return <Cell
    testId={`mcp-peer-${peer.machine_name}-${peer.server.name}`}
    tile={<ServerTile name={peer.server.name} transport={transport} />}
    title={peer.server.name}
    line={<Line color={color}>{peerLine(peer)}</Line>}
    onPress={onOpen}
    pressLabel={`Show ${peer.server.name} on ${peer.machine_name}`}
  />
}

/** A server an agent's own config names: its mark, which agents (the files in a tooltip), and "+" to open it prefilled. */
function FoundRow({ server, full, onAdd }: { server: McpFoundServer; full: boolean; onAdd: () => void }) {
  const t = useTheme()
  const action = foundAction(server, full)
  const unsupported = action.label === 'Unsupported'
  const agents = foundAgents(server)
  return <Cell
    testId={`mcp-found-${server.name}`}
    tile={<ServerTile name={server.name} transport={server.transport} />}
    title={server.name}
    line={<Line color={unsupported ? t.textTertiary : undefined}>{unsupported ? unsupportedWhy(server.unsupported) : agents}</Line>}
    tip={foundFiles(server)}
    onPress={unsupported ? undefined : onAdd}
    disabled={action.disabled}
    pressLabel={`Add ${server.name}`}
    mark={unsupported ? undefined : <Plus />}
  />
}

/** A catalog service: its brand, what agents can do with it, and "+". */
function ServiceRow({ entry, busy, disabled, onAdd }: { entry: CatalogEntry; busy: boolean; disabled: boolean; onAdd: () => void }) {
  return <Cell
    testId={`mcp-service-${entry.id}`}
    tile={<ServerTile name={entry.id} brand={entry.id} />}
    title={entry.name}
    line={<Line>{entry.description}</Line>}
    onPress={onAdd}
    disabled={disabled || busy}
    pressLabel={`Add ${entry.name}`}
    mark={<Plus busy={busy} />}
  />
}

/** D19: Codex's own connectors, which the gateway doesn't manage, kept quietly at the bottom. */
function CodexConnectors({ machineId }: { machineId?: MachineId }) {
  return <>
    <SectionHeading title="Codex connectors" />
    <Integrations only="codex-connectors" machineId={machineId} />
  </>
}
