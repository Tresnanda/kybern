// Settings → Tools across machines on made-up machines: the real app (`main.tsx`) against a loopback fixture daemon per machine.
// The Mac (this computer) and fedora each run the MCP gateway with their own servers, studio is offline and pi-box runs a Kybern
// from before the gateway. `TOOLS_DEMO_SINGLE=1` keeps the Mac alone, which shows no machine chip. Run by `tools.shots.ts`; every
// file and credential stays in its scratch directory.
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { PROTOCOL_VERSION, type MachineCard, type McpPeerServerEntry, type McpServer, type McpServerEntry, type NetworkStatus } from '../../../../packages/kybern-client/src/types.ts'
import { writeMachineRecords } from '../machines/store.ts'
import { writeCredential } from '../environments/credentials.ts'
import { MCP_GATEWAY_FEATURE } from './model.ts'

for (const key of ['KYBERN_DATA_DIR', 'KYBERN_CLIENT_CONFIG_DIR', 'KYBERN_GPUIX_CREDENTIALS_DIR']) {
  if (!process.env[key]) throw Error(`Tools fixture requires ${key}`)
}

const SINGLE = process.env.TOOLS_DEMO_SINGLE === '1'
const all = ['mac', 'fedora', 'studio', 'old'] as const
type Id = typeof all[number]
const ids: readonly Id[] = SINGLE ? ['mac'] : all
const NAMES: Record<Id, string> = { mac: 'MacBook Pro', fedora: 'fedora', studio: 'studio', old: 'pi-box' }
const FEATURES = ['network.v1', 'accounts.shared.v1', 'accounts.login.handoff.v1', MCP_GATEWAY_FEATURE]
const featuresOf = (id: Id) => (id === 'old' ? ['network.v1'] : FEATURES)
const at = new Date().toISOString()
/** A project on the Mac, so the app opens as for someone who has used it. */
const project = { id: 'fixture-project', name: 'acme-web', path: '/fixture/acme-web', is_git: true, brief_in_all_threads: false, created_at: at, updated_at: at }

const keys = ids.map(() => generateKeyPairSync('ed25519'))
const cards = ids.map((machine_id, i): MachineCard => ({
  machine_id, name: NAMES[machine_id], os: machine_id === 'mac' ? 'darwin' : 'linux',
  is_self: machine_id === 'mac', status: machine_id === 'studio' ? 'offline' : 'online', features: featuresOf(machine_id),
  signing_key: keys[i]!.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64'),
} as MachineCard))

// ── Each machine's gateway ───────────────────────────────────────────────────

const http = (url: string): McpServer => ({ transport: { type: 'http', url } })
const stdio = (command: string, ...args: string[]): McpServer => ({ transport: { type: 'stdio', command, args } })
const servers: Record<Id, Record<string, McpServer>> = {
  mac: { linear: http('https://mcp.linear.app/mcp'), notion: http('https://mcp.notion.com/mcp') },
  fedora: { sentry: http('https://mcp.sentry.dev/mcp'), postgres: stdio('npx', '-y', '@modelcontextprotocol/server-postgres', 'postgresql://localhost/app'), filesystem: stdio('npx', '-y', '@modelcontextprotocol/server-filesystem', '/srv') },
  studio: {}, old: {},
}
const status: Record<string, Pick<McpServerEntry, 'status' | 'signed_in' | 'can_sign_in'>> = {
  linear: { status: 'connected', signed_in: true, can_sign_in: true }, notion: { status: 'connected', signed_in: true, can_sign_in: true },
  sentry: { status: 'needs_sign_in', can_sign_in: true }, postgres: { status: 'not_running' }, filesystem: { status: 'connected' },
}
const settingsOf: Record<Id, Record<string, unknown>> = Object.fromEntries(all.map((id) => [id, {
  default_provider: 'claude-code', default_permission_mode: 'supervised', worktrees_default: false, generate_titles: true, notifications: false,
  auto_update_harnesses: false, check_harness_versions: false, auto_update_daemon: false, providers: {},
  background: { session_idle_minutes: 10, max_idle_sessions: 4, terminal_idle_minutes: 60, daemon_idle_exit_minutes: 0, save_power_on_battery: false },
  access: { tailscale: false }, computer_use: { enabled: false, foreground: 'ask', show_cursor: false }, tell_agents_about_kybern: true,
  mcp_gateway: { enabled: true, servers: servers[id] },
}])) as unknown as Record<Id, Record<string, unknown>>

const gatewayOf = (id: Id) => (settingsOf[id].mcp_gateway as { enabled?: boolean; servers?: Record<string, McpServer> })
const entries = (id: Id): McpServerEntry[] => Object.entries(gatewayOf(id).servers ?? {}).map(([name, server]) => ({ name, server, ...(server.enabled === false ? { status: 'off' as const } : status[name] ?? { status: 'unknown' as const }) }))
/** What every other online machine with the gateway shares, as `id` hears it. */
const peers = (id: Id): McpPeerServerEntry[] => (SINGLE ? [] : (['mac', 'fedora'] as Id[]).filter((other) => other !== id).flatMap((other) =>
  entries(other).map((entry) => ({ machine_id: other, machine_name: NAMES[other], online: true, server: { name: entry.name, transport: entry.server.transport.type, status: entry.status } }))))
const list = (id: Id) => ({ enabled: !!gatewayOf(id).enabled, servers: entries(id), machine_name: NAMES[id], peers: peers(id) })
const found = (id: Id) => ({ servers: id === 'fedora'
  ? [{ name: 'grafana', transport: http('https://grafana.internal/mcp').transport, sources: [{ agent: 'codex', provider: 'codex', file: '~/.codex/config.toml' }], added: false }]
  : [{ name: 'figma', transport: http('https://mcp.figma.com/mcp').transport, sources: [{ agent: 'claude', provider: 'claude-code', file: '~/.claude.json' }], added: false }] })

// ── The daemons ──────────────────────────────────────────────────────────────

const network = (id: Id): NetworkStatus => ({ enabled: true, configured: true, removed: false, network_id: 'fixture', self_machine: cards.find((c) => c.machine_id === id)!, members: cards.map((c) => ({ ...c, is_self: c.machine_id === id })), found: [], broker: null, outbox: { queued: 0, failed: 0 }, tailscale: { installed: true, running: true } } as unknown as NetworkStatus)
type Socket = { send: (text: string) => void; data: { id: Id } }
const sockets = new Set<Socket>()

const server = Bun.serve<{ id: Id }>({ port: 0, hostname: '127.0.0.1', fetch(req, s) {
  const url = new URL(req.url)
  const id = (url.pathname.split('/')[1] || 'mac') as Id
  if (id === 'studio') return new Response('Offline', { status: 503 })
  if (url.pathname.endsWith('/ws') && s.upgrade(req, { data: { id } })) return
  const index = ids.indexOf(id)
  if (index >= 0 && url.pathname.endsWith('/.well-known/kybern/machine')) {
    const stamp = new Date().toISOString(), nonce = url.searchParams.get('nonce') ?? ''
    const message = Buffer.from(`kybern-wk-v1\0${nonce}${id}${stamp}${url.host}`)
    return Response.json({ machine_id: id, name: NAMES[id], os: cards[index]!.os, signing_key: cards[index]!.signing_key, at: stamp, proof: sign(null, message, keys[index]!.privateKey).toString('base64') })
  }
  return new Response('Tools fixture', { status: 404 })
}, websocket: {
  open(ws) { sockets.add(ws as unknown as Socket) },
  close(ws) { sockets.delete(ws as unknown as Socket) },
  message(ws, raw) {
    const request = JSON.parse(String(raw)) as { id: number; method: string; params: Record<string, any> }
    const id = ws.data.id
    const gateway = id !== 'old'
    const changed = () => { for (const socket of sockets) if (socket.data.id === id) socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'settings.changed', params: { settings: settingsOf[id] } })) }
    const handlers: Record<string, () => unknown> = {
      'daemon.info': () => ({ protocol_version: PROTOCOL_VERSION, environment_id: id, machine_id: id, hostname: NAMES[id], version: id === 'old' ? '0.24.0' : '0.31.0', os: cards.find((c) => c.machine_id === id)!.os, arch: 'arm64', data_dir: '/fixture', scopes: [], started_at: at, features: featuresOf(id) }),
      'projects.list': () => ({ projects: id === 'mac' ? [project] : [] }),
      'threads.list': () => ({ threads: [] }),
      'events.subscribe': () => ({ subscription_id: `fixture-${id}`, head_seq: 0, replay_ready: true }),
      'tasks.list': () => ({ tasks: [] }),
      'tasks.items.list': () => ({ tasks: [] }),
      'notes.list': () => ({ notes: [] }),
      'terminals.list': () => ({ terminals: [] }),
      'spaces.list': () => ({ spaces: [] }),
      'network.status': () => network(id),
      'network.routes': () => ({ routes: [route(request.params.machine_id)] }),
      'network.client_grant': () => ({ token: 'fixture', scopes: [], routes: [route(request.params.machine_id)], signing_key: cards.find((c) => c.machine_id === request.params.machine_id)?.signing_key }),
      'outbox.list': () => ({ items: [] }),
      'settings.get': () => settingsOf[id],
      'settings.update': () => { settingsOf[id] = request.params.settings; changed(); return settingsOf[id] },
      'providers.list': () => ({ providers: [] }),
      'providers.accounts.list': () => ({ accounts: [] }),
      'usage.limits': () => ({ providers: [], accounts: [] }),
      'integrations.list': () => ({ items: [], warnings: [] }),
      ...(gateway ? {
        'mcp.servers.list': () => list(id),
        'mcp.found': () => found(id),
        'mcp.check': () => entries(id).find((entry) => entry.name === request.params.name),
        'mcp.icon': () => ({ icon: null }),
        'mcp.servers.save': () => { const g = gatewayOf(id); g.servers = { ...g.servers, [request.params.name]: request.params.server }; changed(); return list(id) },
        'mcp.servers.remove': () => { const g = gatewayOf(id); const next = { ...g.servers }; delete next[request.params.name]; g.servers = next; changed(); return list(id) },
      } : {}),
    }
    const handler = handlers[request.method]
    ws.send(JSON.stringify(handler
      ? { jsonrpc: '2.0', id: request.id, result: handler() }
      : { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: `method not found: ${request.method}` } }))
  },
} })
const route = (id: string) => ({ kind: 'direct_advertised' as const, url: `http://127.0.0.1:${server.port}/${id}` })

const config = process.env.KYBERN_CLIENT_CONFIG_DIR!
mkdirSync(config, { recursive: true })
writeMachineRecords(config, cards.map((card) => ({ machineId: card.machine_id, name: card.name, member: true, routes: [route(card.machine_id)], signingKey: card.signing_key!, legacyProfileId: card.machine_id === 'mac' ? 'local' : card.machine_id })))
for (const id of ids) await writeCredential(`machine:${id}`, 'fixture')
writeFileSync(path.join(config, 'network-intro.json'), JSON.stringify({ choice: 'later' }))
process.env.KYBERN_URL = `${route('mac').url.replace('http', 'ws')}/ws`
process.env.KYBERN_TOKEN = 'fixture'
await import('../main.tsx')
process.stdin.on('end', () => { server.stop(true); process.exit(0) })
