// Kybern Connect on made-up machines: the real app (`main.tsx`) against a loopback fixture daemon that holds one `ConnectStatus`.
// `CONNECT_STATUS` names where it starts; `POST /control` changes it while the app runs, as the service would. The computers that are
// only on the account answer under the daemon's own `/relay/<id>`, like the real ones. Run by `connect.shots.ts`.
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { WELL_KNOWN_PATH, wellKnownProofMessage } from '../../../../packages/kybern-client/src/machineRoutes.ts'
import path from 'node:path'
import { EVENTS_FOLLOW_FEATURE, PROTOCOL_VERSION, type ConnectDevice, type ConnectMachine, type ConnectStatus, type ConnectWaiting, type MachineCard, type NetworkStatus } from '../../../../packages/kybern-client/src/types.ts'

for (const key of ['KYBERN_DATA_DIR', 'KYBERN_CLIENT_CONFIG_DIR', 'KYBERN_GPUIX_CREDENTIALS_DIR']) if (!process.env[key]) throw Error(`The Connect fixture requires ${key}`)

const now = Date.now()
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString()
const LONG = process.env.CONNECT_LONG === '1'
const COUNT = Number(process.env.CONNECT_MACHINES ?? 2)
/** `member`: the computers are in the machine network too. */
const MEMBER = process.env.CONNECT_MEMBER === '1'
const NETWORK = MEMBER || process.env.CONNECT_NETWORK === '1'
/** `missing`, `stopped`, or it runs. */
const TAILSCALE = process.env.CONNECT_TAILSCALE ?? 'running'
const has = (what: string) => (process.env.CONNECT_WITH ?? '').split(',').includes(what)

const SELF = 'fixture-laptop'
const OTHERS = [['Studio PC', 'windows'], ['Home server', 'linux'], ['Mac mini', 'darwin'], ['Workstation', 'linux'], ['Old laptop', 'linux'], ['iMac', 'darwin'], ['Office PC', 'windows'], ['Build box', 'linux'], ['Travel laptop', 'darwin']] as const
const machine = (id: string, name: string, os: string, more: Partial<ConnectMachine> = {}): ConnectMachine => ({ id, name, os, online: true, last_active_at: ago(1), this_machine: false, member: MEMBER, ...more })
const machines = (): ConnectMachine[] => [
  machine(SELF, 'MacBook Pro', 'darwin', { this_machine: true, member: NETWORK }),
  ...OTHERS.slice(0, COUNT - 1).map(([name, os], i) => machine(`fixture-${i}`, LONG && i === 0 ? 'The workstation under the desk in the back room of the studio' : has('same-name') && i === 1 ? 'Studio PC' : has('made-up') && i === 1 ? 'srv1544252' : name, os, i % 3 === 2 ? { online: false, last_active_at: ago(60 * 26) } : {})),
]
const phone = (id: string, name: string, os: string, minutes: number): ConnectDevice => ({ id, name, os, last_active_at: ago(minutes), added_at: ago(60 * 24 * 9) })
const PIXEL = phone('d-pixel', LONG ? 'The phone that is always somewhere in the kitchen next to the radio' : 'Pixel 9', 'android', 0)
const PHONES = [PIXEL, phone('d-ipad', 'iPad', 'ios', 60 * 7), phone('d-3', 'iPhone', 'ios', 60 * 2), phone('d-4', LONG ? 'The old phone in the drawer that still gets the news every morning' : 'Galaxy S24', 'android', 60 * 24 * 3), phone('d-5', 'Galaxy Tab S9', 'android', 60 * 24 * 12), phone('d-6', 'Work phone', 'android', 30)]
const devices = PHONES.slice(0, Number(process.env.CONNECT_PHONES ?? 2))
/** Pairings: two phones that go without an account (`paired`), and one the Pixel left behind when it signed in (`left`). */
let tokens = [
  { id: 'tok-0', label: 'bootstrap', created_at: ago(60 * 24 * 30), last_used_at: ago(0) },
  ...(has('paired') ? [{ id: 'tok-1', label: 'Kybern mobile', created_at: ago(60 * 24 * 2), last_used_at: ago(1) }, { id: 'tok-2', label: 'iPad', created_at: ago(60 * 24 * 5), last_used_at: ago(60 * 5) }] : []),
  ...(has('left') ? [{ id: 'tok-3', label: 'Kybern mobile', created_at: ago(60 * 24 * 40), last_used_at: ago(60 * 24 * 20) }, { id: 'tok-4', label: 'Pixel 9', created_at: ago(60 * 24 * 9), last_used_at: ago(2) }, { id: 'tok-5', label: 'Kybern desktop · MacBook Pro', created_at: ago(60 * 24 * 50), last_used_at: ago(60 * 24 * 4) }] : []),
].map((token) => ({ ...token, scopes: [], revoked: false }))
const SIGN_IN = { url: 'https://connect.usekybern.dev/c#K7QM-2XRD', code: 'K7QM-2XRD', expires_at: new Date(now + 600_000).toISOString() }
const account = { id: '1', login: LONG ? 'a-login-as-long-as-github-allows-it-xx' : 'octocat' }
const empty: ConnectStatus = { state: 'signed_out', machines: [], devices: [], waiting: [], joined: [], require_approval: false, allowed: true }
const online: ConnectStatus = { ...empty, state: 'online', account, machines: machines(), devices }
const waiting: ConnectWaiting = { kind: 'connect', device_id: 'd-new', name: 'Galaxy S24', os: 'android', code: '4821', asked_at: ago(1) }
const joining: ConnectWaiting = { kind: 'join', device_id: 'm-new', name: LONG ? 'The build server that stands behind the door of the old storage room' : 'build-server', os: 'linux', code: '0375', asked_at: ago(0) }
const STATUS: Record<string, ConnectStatus> = {
  'signed-out': empty,
  'signing-in': { ...empty, state: 'signing_in', sign_in: SIGN_IN },
  first: { ...online, machines: machines().slice(0, 1), devices: [] },
  second: { ...online, devices: [PIXEL] },
  connected: { ...online, machines: machines().slice(0, 1), devices: [PIXEL] },
  online,
  connecting: { ...online, state: 'connecting' },
  question: { ...empty, state: 'signing_in', sign_in: { ...SIGN_IN, by_link: true, signed_in: account } },
  allow: { ...empty, state: 'signing_in', sign_in: { ...SIGN_IN, by_link: true, signed_in: account, allow: { code: '0375', machines: ['Studio PC'] } } },
  'allow-many': { ...empty, state: 'signing_in', sign_in: { ...SIGN_IN, by_link: true, signed_in: account, allow: { code: '0375', machines: ['Studio PC', 'Mac mini'] } } },
  joining: { ...online, waiting: [joining] },
  'both-waiting': { ...online, require_approval: true, waiting: [waiting, joining] },
  approval: { ...online, require_approval: true, waiting: [waiting] },
  joined: { ...online, joined: [{ kind: 'device', id: PIXEL.id, name: PIXEL.name, at: ago(0) }] },
  'joined-many': { ...online, joined: [PIXEL, devices[1]!].map(({ id, name }) => ({ kind: 'device' as const, id, name, at: ago(0) })).concat([{ kind: 'machine' as never, id: 'fixture-0', name: 'Studio PC', at: ago(0) }]) },
  off: { ...online, state: 'off', allowed: false },
}
const problem = (kind: string, more: object = {}) => ({ kind, subject: 'connect', title: 'x', retryable: true, detail: `connect: ${kind}`, ...more })
const PROBLEM = process.env.CONNECT_PROBLEM ? problem(process.env.CONNECT_PROBLEM) : null
let status: ConnectStatus = { ...STATUS[process.env.CONNECT_STATUS ?? 'signed-out']!, ...(PROBLEM ? { state: 'stopped', problem: PROBLEM as never } : {}) }

const project = { id: 'web', name: 'lumen-web', path: '/fixture/lumen-web', is_git: true, brief_in_all_threads: false, created_at: ago(600), updated_at: ago(1) }
const projectOn = (id: string) => ({ ...project, id: `web-${id}`, repo: { root_commit: 'fixture-root' } })
const thread = (id: string, title: string, minutes: number) => ({ id, project_id: project.id, title, provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'supervised', status: 'idle', cwd: project.path, pinned: false, created_at: ago(minutes + 30), updated_at: ago(minutes), last_seq: 3 })
const THREADS: Record<string, ReturnType<typeof thread>[]> = {
  [SELF]: [thread('t-local', 'Round the totals on the invoice page', 4)],
  'fixture-0': [thread('t-studio', 'Speed up the image import', 2), thread('t-studio-2', 'Add a dark theme to the editor', 50)],
  'fixture-1': [thread('t-server', 'Move the nightly backup to the new disk', 90)],
}
const transcript = (title: string) => [
  { role: 'user', id: 'u1', turn_id: 't1', seq: 1, at: ago(12), message: { parts: [{ type: 'text', text: `${title}.` }] } },
  { role: 'assistant', id: 'a1', turn_id: 't1', seq: 2, at: ago(10), origin: { kind: 'root' }, text: 'Done. The change is in one commit, and the tests pass.' },
  { role: 'turn_summary', turn_id: 't1', seq: 3, at: ago(10), stop_reason: 'end_turn', usage: { input_tokens: 1200, output_tokens: 600, cache_read_tokens: 0, cache_write_tokens: 0 }, duration_ms: 80000, terminal_message_id: 'a1' },
]
const card = ({ id, name, os, online: up }: ConnectMachine): MachineCard => ({ machine_id: id, name, os, status: up ? 'online' : 'offline', is_self: id === SELF, version: versionOf(id), last_seen_at: ago(60 * 26), ...(id === 'fixture-0' ? { ts_name: 'studio-pc.example.ts.net', added_by: SELF } : {}), ...(has('failed-update') && id === 'fixture-1' ? { update: { update_id: 'u1', current_version: '0.40.0', target_version: '0.41.0', latest_version: '0.41.0', status: 'failed', message: 'The download stopped.', checked_at: ago(0) } } : {}) } as unknown as MachineCard)
const versionOf = (id: string) => (has('behind') && (id === 'fixture-0' || id === 'fixture-1') ? '0.40.0' : '0.41.0')
let enabled = NETWORK
const outbox = has('outbox') ? [
  { id: 'o1', operation_id: 'o1', target: 'fixture-0', kind: 'thread_send', payload: {}, state: 'failed', attempts: 3, last_error: 'No project on Studio PC matches lumen-web', created_at: ago(90), expires_at: ago(-600), updated_at: ago(3) },
  { id: 'o2', operation_id: 'o2', target: 'fixture-2', kind: 'files_push', payload: {}, state: 'queued', attempts: 1, created_at: ago(20), expires_at: ago(-600), updated_at: ago(3) },
] : []
const network = (): NetworkStatus => ({ enabled, self_machine: card(machines()[0]!), members: enabled ? (MEMBER ? machines() : machines().slice(0, 1)).map(card) : [card(machines()[0]!)], found: has('found') ? [{ found_id: 'f1', name: 'Kitchen iMac', os: 'macos', ts_name: 'kitchen.example.ts.net', version: '0.41.0', action: 'add' }] : [], outbox: { queued: 0, failed: 0 }, tailscale: { installed: TAILSCALE !== 'missing', running: TAILSCALE === 'running' }, follow_updates: false, keep_reachable: { enabled: true, wanted: true, kind: 'launch_agent', registered: true, running: true } } as unknown as NetworkStatus)
const settings = { default_provider: 'claude-code', default_permission_mode: 'supervised', worktrees_default: false, generate_titles: true, notifications: false, auto_update_harnesses: false, check_harness_versions: false, auto_update_daemon: false, providers: {}, background: { session_idle_minutes: 10, max_idle_sessions: 4, terminal_idle_minutes: 60, daemon_idle_exit_minutes: 0, save_power_on_battery: false }, access: { tailscale: false }, computer_use: { enabled: false, foreground: 'ask', show_cursor: false }, orchestration: { max_active_children: 4, lead_max_children: 6, max_depth: 2, lead_autonomy: 'propose_large', lead_workspace: 'shared', lead_push_without_asking: false, rotation_budget_tokens: 200000 }, tell_agents_about_kybern: true, network: { enabled: true, keep_network_data: true } }
const provider = (kind: string, display_name: string) => ({ kind, display_name, available: true, version: '2.1.0', supported_permission_modes: ['supervised', 'full-access'], models: [{ id: 'default', name: 'Default' }], instances: ['default'] })

const sockets = new Set<Bun.ServerWebSocket<{ id: string }>>()
const change = (patch: Partial<ConnectStatus>) => {
  status = { ...status, ...patch }
  for (const ws of sockets) if (ws.data.id === SELF) ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'connect.changed', params: status }))
}
const fail = (kind: string, more: object = {}) => { throw { code: -32004, message: `connect: ${kind}`, data: { problem: problem(kind, more) } } }
const later = <T,>(value: T, ms: number) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms))

type Call = { id: number; method: string; params: Record<string, any> }
const handlers = (id: string, { params }: Call): Record<string, () => unknown> => ({
  'daemon.info': () => ({ protocol_version: PROTOCOL_VERSION, environment_id: id, machine_id: id, hostname: nameOf(id), version: versionOf(id), os: 'darwin', arch: 'arm64', data_dir: '/fixture', scopes: [], features: ['network.v1', EVENTS_FOLLOW_FEATURE, ...(id !== SELF || process.env.CONNECT_MISSING === '1' ? [] : ['connect.v1'])] }),
  'projects.list': () => ({ projects: THREADS[id] ? [projectOn(id)] : [] }),
  'threads.list': () => ({ threads: params.parent_thread_id ? [] : (THREADS[id] ?? []).map((item) => ({ ...item, project_id: `web-${id}` })) }),
  'threads.get': () => { const found = (THREADS[id] ?? []).find((item) => item.id === params.thread_id) ?? THREADS[id]![0]!; return { thread: found, transcript: transcript(found.title), pending_approvals: [], next_before_seq: null } },
  'threads.target.get': () => ({ target: { provider: { kind: 'claude-code', instance: 'default' } }, account_override: false, effective_permission_mode: 'supervised' }),
  'threads.messages.list': () => ({ messages: [] }),
  'events.subscribe': () => ({ subscription_id: `fixture-${id}-${++subscriptions}`, head_seq: 3, replay_ready: true }),
  'events.follow': () => ({}), 'events.unsubscribe': () => ({}),
  'tasks.list': () => ({ tasks: [] }), 'tasks.items.list': () => ({ tasks: [] }), 'notes.list': () => ({ notes: [] }), 'terminals.list': () => ({ terminals: [] }), 'spaces.list': () => ({ spaces: [] }), 'outbox.list': () => ({ items: outbox }), 'accounts.offers': () => ({ offers: [] }), 'usage.limits': () => ({ providers: [], accounts: [] }),
  'network.status': network,
  'network.set_enabled': () => { enabled = !!params.enabled; return network() },
  'network.code.create': () => ({ code: '482913', endpoints: ['https://macbook-pro.example.ts.net'], expires_at: ago(-10) }),
  'network.doctor': () => ({ generated_at: ago(0), checks: [{ id: 'tailscale.running', status: 'pass', title: 'Tailscale is running' }, { id: 'peer.reach', status: 'fail', title: 'Mac mini doesn’t answer', next_step: 'Wake it, and open Kybern on it.', machine_id: 'fixture-2' }] }),
  'clipboard.status': () => ({ auto: false }),
  'access.tokens.list': () => ({ tokens }),
  'access.tokens.revoke': () => { tokens = tokens.filter((token) => token.id !== params.token_id); return {} },
  'access.exposure.get': () => ({ tailscale: has('exposed'), tailscale_ip: TAILSCALE === 'running' ? '100.64.0.7' : null, listeners: [] }),
  'access.pairing.create': () => ({ code: '482913', expires_at: ago(-10), endpoints: has('exposed') ? ['http://100.64.0.7:4199'] : ['http://127.0.0.1:4199'] }),
  'network.client_grant': () => {
    const target = machines().find((item) => item.id === params.machine_id)
    if (target?.online && process.env.CONNECT_ALLOW_ME === '1') fail('waiting_for_approval', { action: { id: 'wait', label: '', params: { code: '0427' } } })
    if (!target?.online) fail('machine_offline')
    return { token: 'fixture', scopes: [], routes: [{ kind: MEMBER ? 'relay' : 'connect', url: `http://127.0.0.1:${server.port}/relay/${params.machine_id}`, via: SELF }] }
  },
  'machines.info': () => ({ machine_id: id, name: nameOf(id), os: osOf(id), version: '0.41.0', harnesses: [{ kind: 'claude-code', available: true, signed_in: true }, { kind: 'codex', available: true, signed_in: true }], cpu: { model: id === SELF ? 'Apple M3 Pro' : 'AMD Ryzen 7', logical_cores: 12 }, mem: { total_bytes: 32 * 2 ** 30 } }),
  'settings.get': () => settings,
  'providers.list': () => ({ providers: [provider('claude-code', 'Claude Code'), provider('codex', 'Codex')] }),
  'providers.accounts.list': () => ({ accounts: [] }),
  'connect.status': () => status,
  'connect.sign_in': () => {
    if (process.env.CONNECT_SIGN_IN === 'hang') return later({}, 600_000)
    if (process.env.CONNECT_SIGN_IN) fail(process.env.CONNECT_SIGN_IN)
    const sign_in = { ...SIGN_IN, ...(params.by_link ? { by_link: true } : {}) }
    change({ state: 'signing_in', sign_in, problem: undefined })
    return sign_in
  },
  'connect.sign_in.answer': () => { change(params.yes ? STATUS.allow! : { state: 'signed_out', sign_in: undefined }); return {} },
  'connect.sign_in.cancel': () => { change({ state: 'signed_out', sign_in: undefined }); return {} },
  'connect.invite': () => {
    if (process.env.CONNECT_INVITE === 'hang') return later({}, 600_000)
    if (process.env.CONNECT_INVITE) fail(process.env.CONNECT_INVITE)
    const random = (bytes: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString('base64url')
    const link = { v: 1, s: 'https://connect.usekybern.dev', i: random(32), x: random(32), m: crypto.randomUUID(), n: 'MacBook Pro', k: random(32) }
    return { url: `https://connect.usekybern.dev/c#${Buffer.from(JSON.stringify(link)).toString('base64url')}`, expires_at: new Date(Date.now() + 300_000).toISOString() }
  },
  'connect.remove': () => { change(params.kind === 'device' ? { devices: status.devices.filter((item) => item.id !== params.id) } : { machines: status.machines.filter((item) => item.id !== params.id) }); return {} },
  'connect.decide': () => {
    // `CONNECT_DECIDE=gone`: it ran out a moment before. `=again`: it asked anew, with another code.
    if (process.env.CONNECT_DECIDE) {
      change({ waiting: process.env.CONNECT_DECIDE === 'again' ? status.waiting.map((item) => ({ ...item, code: '9134' })) : [] })
      fail('not_found', { title: 'Nobody waits with this code any more', hint: 'Open Kybern on it to ask again.' })
    }
    const asked = status.waiting.find((item) => item.device_id === params.device_id && item.code === params.code)
    change({ waiting: status.waiting.filter((item) => item !== asked), ...(params.allow && asked?.kind === 'join' ? { machines: [...status.machines, machine('m-new', 'build-server', 'linux')] } : params.allow ? { devices: [...status.devices, phone('d-new', 'Galaxy S24', 'android', 0)] } : {}) })
    return {}
  },
  'connect.set': () => { const { seen, try_again: _, ...rest } = params; change({ ...rest, ...(seen ? { joined: status.joined?.filter((item) => !seen.includes(item.id)) } : {}) }); return {} },
  'connect.sign_out': () => { change({ ...empty }); return {} },
  'connect.account.delete': () => { change({ ...empty }); return {} },
})
let subscriptions = 0
const KEYS = generateKeyPairSync('ed25519')
const nameOf = (id: string) => machines().find((item) => item.id === id)?.name ?? id
const osOf = (id: string) => machines().find((item) => item.id === id)?.os ?? 'linux'

const server = Bun.serve<{ id: string }>({
  port: 0, hostname: '127.0.0.1',
  async fetch(req, s) {
    const { pathname } = new URL(req.url)
    if (process.env.CONNECT_LOG) console.error('[fixture]', req.method, pathname)
    if (pathname === '/control') { const patch = await req.json() as Partial<ConnectStatus> & { to?: string }; change(patch.to ? { sign_in: undefined, ...STATUS[patch.to]! } : patch); return new Response('ok') }
    const id = /^\/relay\/([^/]+)/.exec(pathname)?.[1] ?? SELF
    // A computer of the network proves who it is before the app talks to it.
    if (pathname.endsWith(WELL_KNOWN_PATH)) {
      const parts = { nonce: new URL(req.url).searchParams.get('nonce') ?? '', machineId: id, at: new Date().toISOString(), host: new URL(req.url).searchParams.get('host') ?? new URL(req.url).host }
      return Response.json({ machine_id: id, signing_key: Buffer.from(KEYS.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)).toString('base64'), at: parts.at, proof: sign(null, wellKnownProofMessage(parts), KEYS.privateKey).toString('base64') })
    }
    if (pathname.endsWith('/ws') && s.upgrade(req, { data: { id } })) return
    return new Response('fixture', { status: 404 })
  },
  websocket: {
    open: (ws) => { sockets.add(ws) }, close: (ws) => { sockets.delete(ws) },
    async message(ws, raw) {
      const request = JSON.parse(String(raw)) as Call
      if (process.env.CONNECT_LOG && ws.data.id !== SELF || /grant|routes/.test(request.method)) console.error('[fixture]', ws.data.id, request.method)
      if (process.env.CONNECT_CALLS === '1' && /^(events\.|threads\.get$)/.test(request.method)) console.error('[call]', ws.data.id, request.method, JSON.stringify(request.params))
      const handler = handlers(ws.data.id, { ...request, params: request.params ?? {} })[request.method]
      let reply: object
      try { reply = handler ? { result: await handler() } : { error: { code: -32601, message: 'method not found' } } } catch (error) { reply = { error } }
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...reply }))
    },
  },
})

// `CONNECT_ELSEWHERE=1`: at a daemon on another computer, which only an address says. Before anything of the app loads, which reads it once.
if (process.env.CONNECT_ELSEWHERE === '1') {
  process.env.KYBERN_URL = `ws://127.0.0.1:${server.port}/ws`
  process.env.KYBERN_TOKEN = 'fixture'
}
const { CHOICE_FILE } = await import('./choice.ts')
const config = process.env.KYBERN_CLIENT_CONFIG_DIR!
mkdirSync(config, { recursive: true })
if (process.env.CONNECT_NOTICE === '1' || process.env.KYBERN_ONBOARDING === '1') writeFileSync(path.join(config, CHOICE_FILE), '{}')
// The app is at the daemon of its own computer: that is what the data folder's port and token say.
const data = process.env.KYBERN_DATA_DIR!
mkdirSync(data, { recursive: true })
writeFileSync(path.join(data, 'daemon.port'), String(server.port))
writeFileSync(path.join(data, 'daemon.token'), 'fixture', { mode: 0o600 })
await import('../main.tsx')
process.stdin.on('end', () => { server.stop(true); process.exit(0) })
