// The project picker on made-up daemons: the real app (`main.tsx`), with every file and credential in the scratch directory
// `picker.shots.ts` gives it. `PICKER_PROJECTS` is the size of the list, `long` or `coordinator`. With `PICKER_REMOTE` this computer
// has one project and Studio PC has the rest with all their threads, as on a laptop beside a workstation.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { PROTOCOL_VERSION, type Thread } from '../../../../packages/kybern-client/src/types.ts'

for (const key of ['KYBERN_DATA_DIR', 'KYBERN_CLIENT_CONFIG_DIR', 'KYBERN_GPUIX_CREDENTIALS_DIR']) if (!process.env[key]) throw Error(`The picker fixture requires ${key}`)

const KIND = process.env.PICKER_PROJECTS ?? '13'
const REMOTE = !!process.env.PICKER_REMOTE
const now = Date.now()
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString()

const NAMES = ['acme-web', 'acme-api', 'billing', 'design-tokens', 'docs', 'field-notes', 'infra', 'mobile', 'orchard', 'playground', 'search-service', 'status-page', 'website']
const MORE = ['analytics', 'auth-gateway', 'browser-extension', 'changelog', 'cli', 'crawler', 'dashboards', 'email-templates', 'feature-flags', 'ingest', 'landing', 'metrics', 'notifications', 'onboarding', 'payments', 'reports', 'webhooks']
const LONG = ['acme-marketing-website-and-shop-storefront', 'internal-observability-and-incident-dashboards', 'customer-support-inbox-for-enterprise-accounts', 'docs']
const names = KIND === 'long' ? LONG : [...NAMES, ...MORE].slice(0, Number(KIND) || 13)
const project = (id: string, name: string, folder: string, days: number) => ({ id, name, path: `${folder}/${name}`, is_git: true, repo: { root_commit: `root-${id}` }, created_at: ago(days * 1440), updated_at: ago(60) })
const all = names.map((name, i) => project(name, name, '/home/sam/code', 40 - i))
if (KIND === 'long') all.push(project('docs-work', 'docs', '/home/sam/work', 3))
else if (names.length > 1 && !REMOTE) all.push(project('website-old', 'website', '/home/sam/archive', 90))

const thread = (id: string, project_id: string, title: string, minutes: number) => ({
  id, project_id, title, provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'full-access', status: 'idle', cwd: `/fixture/${id}`, pinned: false,
  created_at: ago(minutes + 60), updated_at: ago(minutes), last_seq: 8,
}) as unknown as Thread
// The newest thread belongs to `orchard`, where only agents work; nobody opens it.
const threads = all.flatMap((item, i) => (i < 6 ? [thread(`t-${item.id}`, item.id, `Tidy up ${item.name}`, 200 + i * 60)] : []))
if (all.some((item) => item.id === 'orchard')) threads.push(thread('t-orchard', 'orchard', 'Nightly dependency run', 1))
const talk = (id: string) => [{ role: 'user', id: `${id}-u`, turn_id: `${id}-t`, seq: 1, at: ago(30), message: { parts: [{ type: 'text', text: 'Hello' }] } }]
const loose = { id: 'loose', key: 'KYB-7', scope: 'global', project_id: null, title: 'Write the release post', body: '', status: 'todo', priority: 'none', rank: 1, note_ids: [], runs: [], revision: 1, created_at: ago(300), updated_at: ago(30), status_changed_at: ago(30) }
const settings = { default_provider: 'claude-code', default_permission_mode: 'full-access', worktrees_default: false, generate_titles: true, notifications: false, auto_update_harnesses: false, check_harness_versions: false, auto_update_daemon: false, providers: {}, background: { session_idle_minutes: 10, max_idle_sessions: 4, terminal_idle_minutes: 60, daemon_idle_exit_minutes: 0, save_power_on_battery: false }, access: { tailscale: false }, computer_use: { enabled: false, foreground: 'ask', show_cursor: false } }
const providers = [{ kind: 'claude-code', display_name: 'Claude Code', available: true, supported_permission_modes: ['supervised', 'full-access'], supports_fork: true, supports_steering: true, models: [{ id: 'claude-opus-5-6', display_name: 'Claude Opus 5.6', is_default: true }] }]

// The app files its preferences by the daemon's address, so a relaunch has to find the same ports.
const portsFile = path.join(process.env.KYBERN_DATA_DIR!, 'ports.json')
const ports: number[] = existsSync(portsFile) ? JSON.parse(readFileSync(portsFile, 'utf8')) : []
let subscription = 0
const serve = (id: string, projects: object[], kept: Thread[], slow = 0) => Bun.serve<object>({
  port: ports[id === 'laptop' ? 0 : 1] ?? 0, hostname: '127.0.0.1',
  fetch(req, server) { return new URL(req.url).pathname.endsWith('/ws') && server.upgrade(req, { data: {} }) ? undefined : new Response('{}', { headers: { 'content-type': 'application/json' } }) },
  websocket: {
    async message(ws, raw) {
      const request = JSON.parse(String(raw)) as { id: number; method: string; params: Record<string, string> }
      const p = request.params ?? {}
      const answers: Record<string, () => unknown> = {
        'daemon.info': () => ({ protocol_version: PROTOCOL_VERSION, environment_id: id, machine_id: id, hostname: id, version: '0.36.0', os: 'linux', arch: 'x86_64', features: [] }),
        'projects.list': () => ({ projects }), 'threads.list': () => ({ threads: p.parent_thread_id ? [] : kept }),
        'threads.get': () => ({ thread: kept.find((item) => item.id === p.thread_id), transcript: talk(p.thread_id!), pending_approvals: [], next_before_seq: null }),
        'events.range': () => ({ events: [], has_more: false }), 'events.subscribe': () => ({ subscription_id: `${id}-${++subscription}`, head_seq: 8 }), 'events.unsubscribe': () => ({}),
        'threads.target.get': () => ({ target: { provider: { kind: 'claude-code', instance: 'default' } }, account_override: false, effective_permission_mode: 'full-access' }),
        'threads.messages.list': () => ({ messages: [] }), 'tasks.list': () => ({ tasks: [] }), 'tasks.items.list': () => ({ tasks: [loose] }), 'tasks.items.get': () => ({ task: loose }), 'notes.list': () => ({ notes: [] }), 'terminals.list': () => ({ terminals: [] }),
        'spaces.list': () => ({ spaces: [] }), 'outbox.list': () => ({ messages: [] }), 'queue.list': () => ({ messages: [] }), 'approvals.list': () => ({ approvals: [] }), 'settings.get': () => settings,
        'providers.list': () => ({ providers }), 'providers.accounts.list': () => ({ accounts: [] }), 'providers.accounts.catalog': () => providers[0], 'usage.limits': () => ({ providers: [], accounts: [] }),
        'git.branches': () => ({ current: 'main', branches: [{ name: 'main', is_current: true, remote: false }] }),
      }
      if (slow && (request.method === 'projects.list' || request.method === 'threads.list')) await Bun.sleep(slow)
      const answer = answers[request.method]
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...(answer ? { result: answer() } : { error: { code: -32601, message: 'method not found' } }) }))
    },
  },
})

const servers = [serve('laptop', REMOTE ? [project('dotfiles', 'dotfiles', '/Users/sam', 10), { ...all.find((item) => item.id === 'docs')!, id: 'docs-here', path: '/Users/sam/code/docs' }] : all, REMOTE ? [] : threads)]
if (REMOTE) {
  const studio = serve('studio', all, threads, 600)
  servers.push(studio)
  const config = process.env.KYBERN_CLIENT_CONFIG_DIR!, credentials = process.env.KYBERN_GPUIX_CREDENTIALS_DIR!
  mkdirSync(credentials, { recursive: true })
  writeFileSync(path.join(credentials, 'studio.token'), 'fixture', { mode: 0o600 })
  writeFileSync(path.join(config, 'environments.json'), JSON.stringify({ selected_id: 'local', environments: [{ id: 'studio', name: 'Studio PC', url: `ws://127.0.0.1:${studio.port}/ws`, local: false }] }))
}
writeFileSync(portsFile, JSON.stringify(servers.map((server) => server.port)))
process.env.KYBERN_URL = `ws://127.0.0.1:${servers[0]!.port}/ws`
process.env.KYBERN_TOKEN = 'fixture'
await import('../main.tsx')
process.stdin.on('end', () => { for (const server of servers) server.stop(true); process.exit(0) })
