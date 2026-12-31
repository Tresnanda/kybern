// The MCP gateway in Settings → Tools, without React: how servers sort and read, what a found server's button says, the
// edit form's draft and its checks, and how a per-project or per-thread switch changes the settings. The wire types and their
// meaning are in `crates/kybern-protocol/src/mcp.rs` (mirrored in `packages/kybern-client/src/types.ts`).
import { MCP_MAX_SERVERS, MCP_SERVER_NAME, PROVIDER_DISPLAY_NAME, type McpFoundServer, type McpServersListResult, type McpSelection, type McpServer, type McpServerEntry, type McpServerStatus, type McpTransport, type McpVariable } from '../../../../packages/kybern-client/src/types.ts'
import type { Tone } from '../kit/tone.ts'

/** `daemon.info.features`: the daemon has the gateway (Settings → Tools, the Sign in card, the per-project and per-thread switches). */
export const MCP_GATEWAY_FEATURE = 'mcp.gateway.v1'

export const isFull = (count: number) => count >= MCP_MAX_SERVERS

// ---- the list ----

/** A server waiting for a sign-in needs the reader, so it leads; the rest keep the list's order. */
export function needsSignIn(entry: Pick<McpServerEntry, 'signed_in' | 'status'>): boolean {
  return entry.status === 'needs_sign_in' && !entry.signed_in
}

/** The sheet's Sign in: required, or optional for a server that answers without one but offers it. */
export function offersSignIn(entry: Pick<McpServerEntry, 'signed_in' | 'status' | 'can_sign_in'>): boolean {
  return needsSignIn(entry) || (!entry.signed_in && !!entry.can_sign_in && entry.status !== 'off')
}

export function sortServers<T extends Pick<McpServerEntry, 'signed_in' | 'status'>>(entries: readonly T[]): T[] {
  return [...entries.filter(needsSignIn), ...entries.filter((entry) => !needsSignIn(entry))]
}

/**
 * A list from a call that didn't check the servers (a save, a removal) over the one on screen: a server it reports as not checked keeps the
 * status it was last seen with, so the rows don't flicker to "Not checked yet" until the next check.
 */
export function keepStatuses(shown: McpServersListResult | null, next: McpServersListResult): McpServersListResult {
  if (!shown) return next
  const before = new Map(shown.servers.map((entry) => [entry.name, entry]))
  return {
    ...next,
    servers: next.servers.map((entry) => {
      const old = before.get(entry.name)
      if (entry.status !== 'unknown' || !old || old.status === 'unknown') return entry
      // Switched off or on just now: what it was before says nothing about it.
      if ((old.server.enabled !== false) !== (entry.server.enabled !== false)) return entry
      return { ...entry, status: old.status }
    }),
  }
}

/** The row's one line of status. A stdio server no session uses yet starts on demand, which is not a problem. */
export function statusLabel(entry: Pick<McpServerEntry, 'status' | 'server'>): string {
  switch (entry.status) {
    case 'connected': return 'Connected'
    case 'needs_sign_in': return 'Sign in required'
    case 'failed': return entry.server.transport.type === 'stdio' ? 'Couldn’t start' : 'Couldn’t connect'
    case 'not_running': return 'Starts when needed'
    case 'off': return 'Off'
    default: return 'Not checked yet'
  }
}

/** Colour only where the reader has something to do. */
export function statusTone(status: McpServerStatus): Tone {
  switch (status) {
    case 'needs_sign_in': return 'warning'
    case 'failed': return 'danger'
    default: return 'neutral'
  }
}

/** What a server is, in a few words: its command line, or the host it is at. */
export function serverSummary(transport: McpTransport): string {
  if (transport.type === 'stdio') return [transport.command, ...(transport.args ?? [])].join(' ')
  try { return new URL(transport.url).host || transport.url } catch { return transport.url }
}

/** "Add", or why it can't be: already in the list, or a server Kybern can't reach. */
export function foundAction(found: Pick<McpFoundServer, 'added' | 'unsupported' | 'transport'>, full: boolean): { label: 'Add' | 'Added' | 'Unsupported'; disabled: boolean } {
  if (found.added) return { label: 'Added', disabled: true }
  if (found.unsupported || !found.transport) return { label: 'Unsupported', disabled: true }
  return { label: 'Add', disabled: full }
}

/** Why an Unsupported server can't be added, in its row. */
export function unsupportedWhy(reason: string | null | undefined): string {
  return reason === 'sse' ? 'Uses the old SSE transport' : 'Kybern can’t run it'
}

/** The agents whose configs name it ("Claude Code, Codex"), each once. */
export function foundAgents(found: Pick<McpFoundServer, 'sources'>): string {
  const names = found.sources.map((source) => (source.provider ? PROVIDER_DISPLAY_NAME[source.provider] : null) ?? source.agent)
  return [...new Set(names)].join(', ')
}

/** Where it was found, one line per config, for the tooltip. */
export function foundFiles(found: Pick<McpFoundServer, 'sources'>): string {
  return found.sources.map((source) => [source.file, source.project, source.disabled ? 'off there' : null].filter(Boolean).join(' · ')).join('\n')
}

/** The found servers a reader can still add lead; added and unsupported ones follow. */
export function sortFound<T extends Pick<McpFoundServer, 'added' | 'unsupported' | 'transport'>>(found: readonly T[]): T[] {
  const open = (server: T) => !server.added && !server.unsupported && !!server.transport
  return [...found.filter(open), ...found.filter((server) => !open(server))]
}

/** How many found servers show before "Show all". */
export const FOUND_SHOWN = 5

// ---- per-project and per-thread switches ----

type Selections = Record<string, Record<string, McpSelection>>

/**
 * `projects` or `threads` after turning `server` on or off for `scope` (a project or thread id). Turning it back to what the level above
 * says (`inherited`) removes the choice, so the scope follows that level again; the selection's other fields (account, host) stay.
 */
export function withScopeChoice(map: Selections | undefined, scope: string, server: string, enabled: boolean, inherited: boolean): Selections {
  const next: Selections = { ...map }
  const servers = { ...next[scope] }
  const selection: McpSelection = { ...servers[server] }
  if (enabled === inherited) delete selection.enabled
  else selection.enabled = enabled
  const kept = clean(selection)
  if (kept) servers[server] = kept
  else delete servers[server]
  if (Object.keys(servers).length) next[scope] = servers
  else delete next[scope]
  return next
}

/** The selection without empty fields, or null when nothing is left. */
function clean(selection: McpSelection): McpSelection | null {
  const out: McpSelection = {}
  if (selection.enabled != null) out.enabled = selection.enabled
  if (selection.account) out.account = selection.account
  if (selection.host) out.host = selection.host
  if (selection.use_both) out.use_both = true
  return Object.keys(out).length ? out : null
}

// ---- the edit form ----

export interface VariableDraft {
  /** A key for the row, stable while it is edited. */
  id: string
  name: string
  /** What was typed; empty for a saved secret that is kept. */
  value: string
  secret: boolean
  /** A secret Kybern already keeps: empty `value` keeps it. */
  saved: boolean
  /** Only the person knows it: the agent's config had it written in, or a guide left a stand-in for it. */
  required: boolean
  /** Goes before what is typed (`Bearer `). */
  prefix?: string
}

export interface ServerDraft {
  name: string
  /** The name it was saved under, when editing (a rename). */
  previousName?: string
  kind: 'stdio' | 'http'
  command: string
  /** One argument per line. */
  args: string
  cwd: string
  env: VariableDraft[]
  url: string
  headers: VariableDraft[]
  /** A client registered with the server by hand. */
  oauth: boolean
  clientId: string
  clientSecret: string
  clientSecretSaved: boolean
  issuer: string
  tokenEndpoint: string
  /** The saved server's other settings (on/off, sharing, process, accounts), kept on save. */
  base: Omit<McpServer, 'transport' | 'oauth'> | null
}

let rows = 0
export const variableDraft = (patch: Partial<VariableDraft> = {}): VariableDraft => ({ id: `v${++rows}`, name: '', value: '', secret: false, saved: false, required: false, ...patch })

const fromVariable = (variable: McpVariable, required = false): VariableDraft =>
  variableDraft({ name: variable.name, value: variable.value_redacted ? '' : variable.value, secret: !!variable.secret || !!variable.value_redacted, saved: !!variable.value_redacted, required })

export function emptyDraft(): ServerDraft {
  return { name: '', kind: 'stdio', command: '', args: '', cwd: '', env: [], url: '', headers: [], oauth: false, clientId: '', clientSecret: '', clientSecretSaved: false, issuer: '', tokenEndpoint: '', base: null }
}

function withTransport(draft: ServerDraft, transport: McpTransport, required: readonly string[] = []): ServerDraft {
  const needs = (variable: McpVariable) => required.includes(variable.name)
  if (transport.type === 'stdio') {
    return { ...draft, kind: 'stdio', command: transport.command, args: (transport.args ?? []).join('\n'), cwd: transport.cwd ?? '', env: (transport.env ?? []).map((v) => fromVariable(v, needs(v))) }
  }
  return { ...draft, kind: 'http', url: transport.url, headers: (transport.headers ?? []).map((v) => fromVariable(v, needs(v))) }
}

/** The form for a saved server (Edit). */
export function draftFromServer(name: string, server: McpServer): ServerDraft {
  const { transport, oauth, ...base } = server
  let draft: ServerDraft = { ...withTransport(emptyDraft(), transport), name, previousName: name, base }
  if (oauth?.mode === 'manual') {
    const secret = oauth.client_secret
    draft = { ...draft, oauth: true, clientId: oauth.client_id, clientSecret: secret?.value_redacted ? '' : secret?.value ?? '', clientSecretSaved: !!secret?.value_redacted, issuer: oauth.issuer ?? '', tokenEndpoint: oauth.token_endpoint ?? '' }
  }
  return draft
}

/** The form for a server found in an agent's config (Add): the values written into that config are asked for again. */
export function draftFromFound(found: McpFoundServer): ServerDraft {
  const draft = { ...emptyDraft(), name: found.name }
  return found.transport ? withTransport(draft, found.transport, found.values_to_enter ?? []) : draft
}

/** The row to focus first: a value the agent's config had that must be entered again. */
export function firstToEnter(draft: ServerDraft): string | null {
  const list = draft.kind === 'stdio' ? draft.env : draft.headers
  return list.find((row) => row.required && !row.value && !row.saved)?.id ?? null
}

const toVariable = (row: VariableDraft): McpVariable =>
  row.saved && !row.value
    ? { name: row.name.trim(), value: '', secret: true, value_redacted: true }
    : { name: row.name.trim(), value: `${row.value ? row.prefix ?? '' : ''}${row.value}`, ...(row.secret ? { secret: true } : {}) }

const used = (row: VariableDraft) => !!row.name.trim() || !!row.value || row.saved

/** What Save sends as `server`. */
export function serverFromDraft(draft: ServerDraft): McpServer {
  const transport: McpTransport = draft.kind === 'stdio'
    ? {
        type: 'stdio',
        command: draft.command.trim(),
        args: draft.args.split('\n').map((arg) => arg.trim()).filter(Boolean),
        ...(draft.cwd.trim() ? { cwd: draft.cwd.trim() } : {}),
        env: draft.env.filter(used).map(toVariable),
      }
    : { type: 'http', url: draft.url.trim(), headers: draft.headers.filter(used).map(toVariable) }
  const { process: mode, ...base } = draft.base ?? {}
  const server: McpServer = { ...base, ...(draft.kind === 'stdio' && mode ? { process: mode } : {}), transport }
  if (draft.kind === 'http' && draft.oauth) {
    const secret = draft.clientSecret ? { value: draft.clientSecret } : draft.clientSecretSaved ? { value: '', value_redacted: true } : null
    server.oauth = {
      mode: 'manual',
      client_id: draft.clientId.trim(),
      ...(secret ? { client_secret: secret } : {}),
      ...(draft.issuer.trim() ? { issuer: draft.issuer.trim() } : {}),
      ...(draft.tokenEndpoint.trim() ? { token_endpoint: draft.tokenEndpoint.trim() } : {}),
    }
  }
  return server
}

export interface DraftErrors {
  name?: string
  command?: string
  url?: string
  clientId?: string
  /** By row id. */
  rows: Record<string, string>
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

/** What stops Save, as the line under each field. `taken`: the other servers' names. */
export function draftErrors(draft: ServerDraft, taken: readonly string[]): DraftErrors {
  const errors: DraftErrors = { rows: {} }
  const name = draft.name.trim()
  if (!name) errors.name = 'Enter a name'
  else if (name.startsWith('kybern')) errors.name = 'Choose a name that doesn’t start with “kybern”'
  else if (!MCP_SERVER_NAME.test(name)) errors.name = 'Use up to 48 lowercase letters, digits, - and _, starting with a letter'
  else if (name !== draft.previousName && taken.includes(name)) errors.name = 'Choose a name no other server has'
  if (draft.kind === 'stdio') {
    if (!draft.command.trim()) errors.command = 'Enter the command that starts the server'
  } else {
    const url = draft.url.trim()
    if (!url) errors.url = 'Enter the server’s address'
    else if (!/^https?:\/\/[^\s/]+/i.test(url)) errors.url = 'Enter an address that starts with https://'
    if (draft.oauth && !draft.clientId.trim()) errors.clientId = 'Enter the client ID'
  }
  const pattern = draft.kind === 'stdio' ? ENV_NAME : HEADER_NAME
  for (const row of draft.kind === 'stdio' ? draft.env : draft.headers) {
    if (!used(row) && !row.required) continue
    if (!row.name.trim()) errors.rows[row.id] = 'Enter a name'
    else if (!pattern.test(row.name.trim())) errors.rows[row.id] = draft.kind === 'stdio' ? 'Use letters, digits and _' : 'Use letters, digits and -'
    else if (row.required && !row.value && !row.saved) errors.rows[row.id] = `Enter ${row.name.trim()}`
  }
  return errors
}

export const hasErrors = (errors: DraftErrors) => !!(errors.name || errors.command || errors.url || errors.clientId || Object.keys(errors.rows).length)
