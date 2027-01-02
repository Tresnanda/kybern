// "Update all" on made-up machines: the real app (`main.tsx`) against one loopback fixture daemon per machine, with this app's own
// release on a local signed feed. Nothing here can reach a real Kybern or a real agent. `updateAll.shots.ts` drives it, and moves
// the machines with `POST /control`: what a machine says about its version, its agents, its threads, or that it is away.
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { PROTOCOL_VERSION, type DaemonUpdate, type HarnessUpdate, type MachineCard, type NetworkStatus, type ProviderKind } from '../../../../packages/kybern-client/src/types.ts'
import { writeCredential } from '../environments/credentials.ts'
import { writeMachineRecords } from '../machines/store.ts'
import { appImageName } from '../platform/linuxPackage.ts'
import { RELEASE_NOTES, testKey } from '../platform/verify.feed.ts'

for (const key of ['KYBERN_DATA_DIR', 'KYBERN_CLIENT_CONFIG_DIR', 'KYBERN_GPUIX_CREDENTIALS_DIR']) if (!process.env[key]) throw Error(`The fixture requires ${key}`)

const OLD = '0.36.0', NEW = '0.37.0'
/** `behind`: every machine has something to update. `current`: nothing has. `restarted`: the app after its own update. `old`: Studio PC's Kybern knows none of the update methods. */
const scenario = process.env.UPDATE_ALL_SCENARIO ?? 'behind'
const behind = scenario !== 'current'
const config = process.env.KYBERN_CLIENT_CONFIG_DIR!
mkdirSync(config, { recursive: true })

const NAMES = { laptop: 'Laptop', studio: 'Studio PC', build: 'Build server', home: 'Home server' } as const
type Id = keyof typeof NAMES
const ids = Object.keys(NAMES) as Id[]
const OS: Record<Id, string> = { laptop: 'linux', studio: 'windows', build: 'linux', home: 'linux' }
const FEATURES = ['network.v1', 'update.v1', 'update.progress.v1', 'update.app.v1', 'harness.update.v1', 'harness.check.v1']
const at = new Date().toISOString()

const record = (kind: ProviderKind, version: string, latest: string): HarnessUpdate => ({ kind, status: 'current', message: '', version, checked_at: at, latest_version: latest, update_available: version !== latest, install: 'npm', latest_checked_at: at })
interface Machine { version: string; online: boolean; records: HarnessUpdate[]; update: DaemonUpdate; threads: number; terminals: number; hang: string[] }
const update = (patch: Partial<DaemonUpdate>): DaemonUpdate => ({ status: 'not_checked', message: '', current_version: OLD, latest_version: null, checked_at: null, ...patch })
const agents = (...kinds: [ProviderKind, string, string][]) => kinds.map(([kind, version, latest]) => record(kind, behind ? version : latest, latest))
const version = behind && scenario !== 'restarted' ? OLD : NEW
const machines: Record<Id, Machine> = {
  laptop: { version, online: true, records: agents(['claude-code', scenario === 'restarted' ? '2.1.400' : '2.1.390', '2.1.400'], ['codex', '0.170.0', '0.170.0']), update: update({ current_version: version }), threads: 0, terminals: 1, hang: [] },
  studio: { version: behind ? OLD : NEW, online: true, records: agents(['claude-code', '2.1.390', '2.1.400'], ['codex', '0.168.0', '0.170.0'], ['opencode', '1.4.0', '1.5.0']), update: update({}), threads: 2, terminals: 2, hang: [] },
  build: { version: behind ? OLD : NEW, online: true, records: agents(['codex', '0.168.0', '0.170.0']), update: update({}), threads: 0, terminals: 0, hang: [] },
  home: { version: OLD, online: false, records: [], update: update({}), threads: 0, terminals: 0, hang: [] },
}

const project = { id: 'fixture-project', name: 'acme-web', path: '/fixture/acme-web', is_git: true, brief_in_all_threads: false, created_at: at, updated_at: at }
const thread = { id: 'fixture-thread', project_id: project.id, title: 'Fix the checkout totals', provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'supervised', status: 'idle', cwd: project.path, pinned: false, created_at: at, updated_at: at, last_seq: 3 }
const transcript = [
  { role: 'user', id: 'u1', turn_id: 't1', seq: 1, at, message: { parts: [{ type: 'text', text: 'The checkout total is off by the shipping fee when a coupon is applied.' }] } },
  { role: 'assistant', id: 'a1', turn_id: 't1', seq: 2, at, origin: { kind: 'root' }, text: 'The coupon was subtracted after shipping was added. I moved the discount before shipping and added a test.', complete: true },
  { role: 'turn_summary', turn_id: 't1', seq: 3, at, stop_reason: 'end_turn', usage: { input_tokens: 1200, output_tokens: 600, cache_read_tokens: 0, cache_write_tokens: 0 }, duration_ms: 48000, terminal_message_id: 'a1' },
]

const keys = Object.fromEntries(ids.map((id) => [id, generateKeyPairSync('ed25519')])) as Record<Id, ReturnType<typeof generateKeyPairSync>>
const signingKey = (id: Id) => (keys[id].publicKey as never as { export(o: object): Buffer }).export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64')
const card = (id: Id, from: Id): MachineCard => ({ machine_id: id, name: NAMES[id], os: OS[id], is_self: id === from, status: machines[id].online ? 'online' : 'offline', version: machines[id].version, features: FEATURES, signing_key: signingKey(id), last_seen_at: new Date(Date.now() - 3 * 3600_000).toISOString(), update: machines[id].update, allow: {},
  harnesses: machines[id].records.map((item) => ({ kind: item.kind, available: true, signed_in: true })) } as never as MachineCard)
const network = (from: Id): NetworkStatus => ({ enabled: true, configured: true, removed: false, network_id: 'fixture', self_machine: card(from, from), members: ids.map((id) => card(id, from)), found: [], outbox: { queued: 0, sending: 0, failed: 0 }, tailscale: { installed: true, running: true }, keep_reachable: null, follow_updates: false } as never as NetworkStatus)
const settings = { default_provider: 'claude-code', default_permission_mode: 'supervised', worktrees_default: false, generate_titles: true, notifications: false, auto_update_harnesses: false, check_harness_versions: true, auto_update_daemon: false, update_track: 'stable', providers: {}, background: { session_idle_minutes: 10, max_idle_sessions: 4, terminal_idle_minutes: 60, daemon_idle_exit_minutes: 0, save_power_on_battery: false }, access: { tailscale: false }, computer_use: { enabled: false, foreground: 'ask', show_cursor: false }, orchestration: { max_active_children: 4, lead_max_children: 6, max_depth: 2, lead_autonomy: 'propose_large', lead_workspace: 'shared', lead_push_without_asking: false, rotation_budget_tokens: 200000 }, tell_agents_about_kybern: true }
const provider = (kind: ProviderKind, name: string, item: HarnessUpdate) => ({ kind, display_name: name, available: true, version: item.version, binary_path: `/usr/local/bin/${kind}`, supported_permission_modes: ['supervised', 'full-access'], supports_fork: true, supports_model_switch: true, models: [{ id: 'default', name: 'Default' }] })

// ── This app's release: an AppImage it downloads, verifies and swaps in, all inside the scratch folder ──

const key = testKey()
const image = path.join(config, 'Kybern.AppImage')
writeFileSync(image, 'the running copy', { mode: 0o755 })
const release = Buffer.alloc(512 * 1024)
release.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0x41, 0x49, 2]); release[18] = process.arch === 'arm64' ? 183 : 62
const signature = key.signFile(release, appImageName(NEW))
const resources = path.join(config, 'resources')
mkdirSync(resources, { recursive: true }); writeFileSync(path.join(resources, 'package'), 'appimage')

// ── The daemons ──

const sockets = new Map<Id, Set<Bun.ServerWebSocket<{ id: Id }>>>(ids.map((id) => [id, new Set()]))
const tell = (id: Id, method: string, params: unknown) => { for (const ws of sockets.get(id)!) ws.send(JSON.stringify({ jsonrpc: '2.0', method, params })) }
const requests: string[] = []
/** What the shots script changes: patches by machine, told to whoever listens. */
function control(patches: Partial<Record<Id, Partial<Machine> & { agents?: Partial<Record<ProviderKind, Partial<HarnessUpdate>>> }>>) {
  for (const [id, { agents: kinds, ...patch }] of Object.entries(patches) as [Id, NonNullable<(typeof patches)[Id]>][]) {
    Object.assign(machines[id], patch)
    if (kinds) { machines[id].records = machines[id].records.map((item) => ({ ...item, ...kinds[item.kind] })); tell(id, 'harness_updates.changed', { updates: machines[id].records }) }
    if (patch.online === false) for (const ws of sockets.get(id)!) ws.close()
  }
  tell('laptop', 'network.changed', network('laptop'))
}
const route = (id: string) => ({ kind: 'direct_advertised' as const, url: `http://127.0.0.1:${server.port}/${id}` })
const server: Bun.Server<{ id: Id }> = Bun.serve<{ id: Id }>({ port: 0, hostname: '127.0.0.1', async fetch(req, s): Promise<Response | undefined> {
  const url = new URL(req.url)
  if (url.pathname === '/latest.json') return Response.json({ version: behind ? NEW : version, notes: RELEASE_NOTES, platforms: { [`linux-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-gpuix`]: { url: `http://127.0.0.1:${server.port}/release`, signature } } })
  if (url.pathname === '/release') return new Response(release)
  if (url.pathname === '/control') { control(await req.json() as never); return Response.json(requests) }
  const id = url.pathname.split('/')[1] as Id
  if (!machines[id]?.online) return new Response('Offline', { status: 503 })
  if (url.pathname.endsWith('/ws') && s.upgrade(req, { data: { id } })) return
  if (url.pathname.endsWith('/.well-known/kybern/machine')) {
    const stamp = new Date().toISOString(), nonce = url.searchParams.get('nonce') ?? ''
    const proof = sign(null, Buffer.from(`kybern-wk-v1\0${nonce}${id}${stamp}${url.host}`), keys[id].privateKey as never).toString('base64')
    return Response.json({ machine_id: id, name: NAMES[id], os: OS[id], signing_key: signingKey(id), at: stamp, proof })
  }
  return new Response('Update all fixture', { status: 404 })
}, websocket: {
  open(ws) { sockets.get(ws.data.id)!.add(ws) },
  close(ws) { sockets.get(ws.data.id)!.delete(ws) },
  message(ws, raw) {
    const request = JSON.parse(String(raw)) as { id: number; method: string; params: Record<string, any> }
    const id = ws.data.id, machine = machines[id]
    if (/_updates?\.(run|check)/.test(request.method)) requests.push(`${request.method} ${id}${request.params?.kind ? ` ${request.params.kind}` : ''}`)
    const names: Partial<Record<ProviderKind, string>> = { 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode' }
    const handlers: Record<string, () => unknown> = {
      'daemon.info': () => ({ protocol_version: PROTOCOL_VERSION, environment_id: id, machine_id: id, hostname: NAMES[id], version: machine.version, os: OS[id], arch: 'x86_64', data_dir: '/fixture', scopes: ['orchestration_read', 'orchestration_operate', 'network_admin'], started_at: at, features: FEATURES, network_protocol: 1 }),
      'daemon.activity': () => ({ connections: 1, live_sessions: machine.threads, idle_sessions: 0, running_threads: machine.threads, terminals: machine.terminals, queued_messages: 0 }),
      'projects.list': () => ({ projects: id === 'laptop' ? [project] : [] }), 'threads.list': () => ({ threads: id === 'laptop' && !request.params.parent_thread_id ? [thread] : [] }),
      'threads.get': () => ({ thread, transcript, pending_approvals: [], next_before_seq: null }), 'threads.messages.list': () => ({ messages: [] }), 'threads.target.get': () => ({ target: { provider: thread.provider }, account_override: false, effective_permission_mode: 'supervised' }),
      'tasks.list': () => ({ tasks: [] }), 'tasks.items.list': () => ({ tasks: [] }), 'notes.list': () => ({ notes: [] }),
      'terminals.list': () => ({ terminals: [] }), 'spaces.list': () => ({ spaces: [] }), 'outbox.list': () => ({ items: [] }), 'usage.limits': () => ({ providers: [], accounts: [] }),
      'events.subscribe': () => ({ subscription_id: `fixture-${id}`, head_seq: 0, replay_ready: true }),
      'network.status': () => network(id), 'network.routes': () => ({ routes: [route(request.params.machine_id)] }),
      'network.client_grant': () => ({ token: 'fixture', scopes: [], routes: [route(request.params.machine_id)], signing_key: signingKey(request.params.machine_id as Id) }),
      'machines.info': () => ({ harnesses: card(id, id).harnesses }),
      'settings.get': () => settings,
      'providers.list': () => ({ providers: machine.records.map((item) => provider(item.kind, names[item.kind]!, item)) }),
      'providers.accounts.list': () => ({ accounts: [] }),
      'harness_updates.list': () => ({ updates: machine.records }),
      'harness_updates.check': () => ({ updates: machine.records }),
      'harness_updates.run': () => { control({ [id]: { agents: { [request.params.kind]: { status: machine.threads ? 'waiting' : 'updating' } } } }); return machine.records.find((item) => item.kind === request.params.kind) },
      'daemon_update.status': () => machine.update,
      'daemon_update.run': () => { machine.update = update({ update_id: `${id}-${requests.length}`, status: 'waiting', current_version: machine.version, target_version: NEW, message: '' }); control({}); return machine.update },
      'app_updater.attach': () => ({}), 'app_updater.report': () => ({}),
    }
    const unknown = scenario === 'old' && id === 'studio' && /^(harness_updates|daemon_update|daemon\.activity|settings)/.test(request.method)
    const handler = unknown ? undefined : handlers[request.method]
    ws.send(JSON.stringify(handler ? { jsonrpc: '2.0', id: request.id, result: handler() } : { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'method not found' } }))
  },
} })

writeMachineRecords(config, ids.map((id) => ({ machineId: id, name: NAMES[id], member: true, routes: [route(id)], signingKey: signingKey(id), legacyProfileId: id === 'laptop' ? 'local' : id })))
for (const id of ids) await writeCredential(`machine:${id}`, 'fixture')
writeFileSync(path.join(config, 'connect-offer.json'), JSON.stringify({ choice: 'later' }))
writeFileSync(path.join(config, 'ssh-config'), '')
writeFileSync(path.join(config, 'control-url'), `http://127.0.0.1:${server.port}/control`)
Object.assign(process.env, {
  KYBERN_URL: `${route('laptop').url.replace('http', 'ws')}/ws`, KYBERN_TOKEN: 'fixture', KYBERN_GPUIX_THREAD: thread.id, KYBERN_SSH_CONFIG: path.join(config, 'ssh-config'),
  KYBERN_UPDATE_FEED: `http://127.0.0.1:${server.port}/latest.json`, KYBERN_UPDATE_PUBKEY: key.pubkey, KYBERN_UPDATE_NO_RELAUNCH: '1', KYBERN_UPDATE_FIRST_CHECK_MS: '200', KYBERN_GPUIX_VERSION: version,
  KYBERN_GPUIX_RESOURCES: resources, APPIMAGE: image, APPDIR: path.dirname(process.execPath),
})
await import('../main.tsx')
process.stdin.on('end', () => { void server.stop(true); process.exit(0) })
