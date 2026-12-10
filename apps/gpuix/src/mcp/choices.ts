// What the per-project and per-thread tool settings offer for each server name (design `mcp-gateway` D7, D10), without React:
// whether it is on, which account and which machine it uses, and "Use both". A name can be this machine's, another machine's, or
// both; `mcp.servers.list { project_id | thread_id }` says what the level asked for gets (`scope`, and each peer's `route`), and a
// choice is saved as `settings.mcp_gateway.projects|threads.<id>.<name>` (`McpSelection`).
import type { McpAccount, McpPeerServerEntry, McpSelection, McpServerEntry, McpServersListResult, McpServerStatus, McpTransport } from '../../../../packages/kybern-client/src/types.ts'

type Selections = Record<string, Record<string, McpSelection>>

/** One name in the tool settings: this machine's server and the machines that share one of that name. */
export interface ToolChoice {
  name: string
  local: McpServerEntry | null
  /** Other machines' servers of this name, by machine name. */
  peers: McpPeerServerEntry[]
  /** The local server's accounts (another machine's account is that machine's choice). */
  accounts: McpAccount[]
  /** Sessions here get it. */
  enabled: boolean
  /** What the level above says. */
  inherited: boolean
  /** This level's own choice. */
  selection: McpSelection
  /** The account sessions here use. */
  account: string | null
  /** The machine whose server takes the plain name: `null` for this machine's. */
  host: string | null
  both: boolean
}

/** Whether a name has anything to pick besides on or off: a second account, or a second machine. */
export const hasChoices = (choice: ToolChoice) => choice.accounts.length > 1 || (choice.local ? 1 : 0) + choice.peers.length > 1

/** Where a name runs when there is nothing to pick: the one other machine that has it. */
export const onlyElsewhere = (choice: ToolChoice) => (!choice.local && choice.peers.length === 1 ? choice.peers[0]!.machine_name : null)

/** Every name the level gets or could get, this machine's first in list order, then other machines' by name. */
export function toolChoices(list: McpServersListResult): ToolChoice[] {
  const peersOf = new Map<string, McpPeerServerEntry[]>()
  for (const peer of list.peers ?? []) peersOf.set(peer.server.name, [...(peersOf.get(peer.server.name) ?? []), peer])
  for (const peers of peersOf.values()) peers.sort((a, b) => a.machine_name.localeCompare(b.machine_name))
  const choice = (name: string, local: McpServerEntry | null): ToolChoice => {
    const peers = peersOf.get(name) ?? []
    const selection = local?.scope?.selection ?? {}
    const picked = peers.find((peer) => peer.route === name)
    const enabled = local ? (local.scope?.enabled ?? local.server.enabled !== false) || !!picked : peers.some((peer) => !!peer.route)
    const inherited = local ? local.scope?.inherited ?? local.server.enabled !== false : true
    const both = !!selection.use_both || peers.some((peer) => !!peer.route && peer.route !== name)
    const accounts = local?.server.accounts ?? []
    // A name only other machines have goes to the first that is online when nothing picks one.
    const host = picked?.machine_id ?? selection.host ?? (local ? null : peers.find((peer) => peer.online)?.machine_id ?? peers[0]?.machine_id ?? null)
    return { name, local, peers, accounts, enabled, inherited, selection, account: local?.scope?.account ?? defaultAccount(local) ?? null, host, both }
  }
  const locals = list.servers.map((entry) => choice(entry.name, entry))
  const remote = [...peersOf.keys()].filter((name) => !list.servers.some((entry) => entry.name === name)).sort().map((name) => choice(name, null))
  return [...locals, ...remote]
}

function defaultAccount(local: McpServerEntry | null): string | undefined {
  const server = local?.server
  if (!server?.accounts?.length) return undefined
  return server.accounts.some((account) => account.id === server.default_account) ? server.default_account! : server.accounts[0]!.id
}

/** The picker's label: the account, then the machine when it isn't this one (`here`, named only when nothing else is), or "Both". */
export function choiceSummary(choice: ToolChoice, here = 'This machine'): string {
  const parts: string[] = []
  // Another machine's server uses that machine's account, so this machine's choice of one doesn't show.
  if (choice.accounts.length > 1 && !(choice.host && !choice.both)) parts.push(choice.accounts.find((account) => account.id === choice.account)?.label ?? choice.accounts[0]!.label)
  if (choice.both) parts.push('Both')
  else if (choice.host) parts.push(choice.peers.find((peer) => peer.machine_id === choice.host)?.machine_name ?? 'Another machine')
  else if (!parts.length) parts.push(here)
  return parts.join(' · ')
}

/**
 * `projects` or `threads` after changing `server`'s choice at `scope` (a project or thread id) by `patch`: `null` removes a field, so
 * the level above decides it again. An empty choice is removed, and so is a scope left with none.
 */
export function withSelection(map: Selections | undefined, scope: string, server: string, patch: { [K in keyof McpSelection]?: McpSelection[K] | null }): Selections {
  const next: Selections = { ...map }
  const servers = { ...next[scope] }
  const merged: McpSelection = { ...servers[server] }
  for (const [key, value] of Object.entries(patch) as [keyof McpSelection, unknown][]) {
    if (value == null || value === false) delete merged[key]
    else (merged as Record<string, unknown>)[key] = value
  }
  if (Object.keys(merged).length) servers[server] = merged
  else delete servers[server]
  if (Object.keys(servers).length) next[scope] = servers
  else delete next[scope]
  return next
}

/** The machine picker's change: this machine (`null`) or another one, and Use both off. */
export const pickHost = (host: string | null) => ({ host, use_both: null })

/** "From your other machines": the row's one line. */
export function peerLine(peer: Pick<McpPeerServerEntry, 'machine_name' | 'online'> & { server: { status: McpServerStatus } }): string {
  if (!peer.online) return `${peer.machine_name} · Offline`
  switch (peer.server.status) {
    case 'needs_sign_in': return `Sign in required on ${peer.machine_name}`
    case 'failed': return `${peer.machine_name} · Couldn’t connect`
    case 'off': return `${peer.machine_name} · Off`
    case 'not_running': return `${peer.machine_name} · Starts when needed`
    case 'connected': return `${peer.machine_name} · Connected`
    // Not checked there lately: only where it runs.
    default: return peer.machine_name
  }
}

/** Another machine's server as a tile draws it: only its kind is known here, which picks the fallback glyph. */
export const peerTransport = (kind: string): McpTransport => (kind === 'stdio' ? { type: 'stdio', command: '' } : { type: 'http', url: '' })
