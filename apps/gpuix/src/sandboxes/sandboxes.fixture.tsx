// Sandboxes on a made-up daemon: the real app (`main.tsx`) against a loopback fixture that answers the sandbox calls from
// memory. No service is ever contacted. Run by `sandboxes.shots.ts`; every file and credential stays in its scratch directory.
//
// `SANDBOX_DEMO`: `none` (nothing set up), `service` (step 1 done), `ready` (set up, no threads), `used` (threads in every group).
// `SANDBOX_THREAD` opens a thread, `SANDBOX_CARD=env|setup` puts a card in the one that starts, `SANDBOX_FLOW=fail` ends the
// Claude sign-in in a refusal. A key that starts with "bad" is refused. `SANDBOX_CONNECT` is what comes of approving instabox in the
// browser: `ok` (the default; after a while), `wait` (nobody decides), `checking` (stays there), `denied`, `expired`, `limited` or `offline`.
//
// For the Run on picker: `SANDBOX_MACHINES` adds other computers, each a second made-up daemon (`studio` has acme-web, `build`
// doesn't, `travel` has it and is offline; `mini`, `rack`, `office` and `lab` are like `studio`), `SANDBOX_PROJECT=plain|group` makes acme-web a folder without git or a group,
// `SANDBOX_SIZES=none` leaves the sizes unanswered, `SANDBOX_OFF` is a daemon from before sandboxes (with `SANDBOX_OWNER`, this computer's only), `SANDBOX_TASK` puts a task
// in Up next, and `SANDBOX_SENT` names the file that receives what `threads.create` was asked, or the text of a queued message. The starting thread takes
// `SANDBOX_STEP`, `SANDBOX_PROGRESS=40/190` and `SANDBOX_QUEUED=2` (messages that wait for it).
// The Sandboxes page: `SANDBOX_NO_LIST` is a daemon without `sandboxes.list`, `SANDBOX_ALONE` leaves only the lead chat's agents in a
// sandbox (with `SANDBOX_AGENTS=thirteen`), and `SANDBOX_LIST=fails` can't list them.
// `SANDBOX_SYSTEM=omarchy` has coupon-lab run it. `SANDBOX_OLD` is a daemon without the choice of a system or between two sign-ins; `SANDBOX_CHOSEN` is the one every thread was started with.
//
// Seen from another machine: `SANDBOX_OWNER=studio` has Studio PC keep every thread, with the services, sizes, sign-ins and limit,
// while the daemon the app is at keeps none. `SANDBOX_HERE` is what that daemon has itself: `same` (the default: a person's machines
// share it), `none` (it didn't hear of any yet) or `split` (Boat here, instabox only on Studio PC, as with an older Kybern there).
//
// For agents in sandboxes (`agents.fixture.ts`): `SANDBOX_THREAD=lead` with `SANDBOX_AGENTS=working|unpriced|one|starting|settled`,
// and `SANDBOX_CARD=agents|pull|pull-short`. `SANDBOX_IPHONE` gives instabox Macs for iPhones: `no-mac` has none saved. For costs, the limit and failures: `cost.fixture.ts`, with `SANDBOX_THREAD=failed|lost`.
// For whose sign-in is used: `signIns.fixture.ts`.
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { agentChildren, agentRequests, agentsSummary, agentThreads, answerAgentRequest, LEAD, leadCards, leadTalk, leadThread, stopAgents } from './agents.fixture.ts'
import { aheadHandlers, listAhead, renameAhead } from './ahead.fixture.ts'
import { answerLimit, costHandlers, costOfBox, failedProblem, KEY_REFUSED, limitCard, lostWith, monthlyLimit, noticesOf, deleteBox, projectHasBoxes, unsavedWith, leftAt } from './cost.fixture.ts'
import { AT, connectThere, ENDED, endedTurn, withServices } from './signIns.fixture.ts'
import { workHandlers } from './work.fixture.ts'
import { sandboxesOfThreads } from '../../../../packages/kybern-client/src/sandboxList.ts'
import { PROTOCOL_VERSION, type ProviderKind, type ProviderStatus, type SandboxConnectFlow, type SandboxServiceInfo, type SandboxSignIn, type SandboxSignInFlow, type SandboxSystemInfo, type Thread } from '../../../../packages/kybern-client/src/types.ts'

for (const key of ['KYBERN_DATA_DIR', 'KYBERN_CLIENT_CONFIG_DIR', 'KYBERN_GPUIX_CREDENTIALS_DIR']) if (!process.env[key]) throw Error(`Sandboxes fixture requires ${key}`)

const DEMO = process.env.SANDBOX_DEMO ?? 'none'
const OPEN = process.env.SANDBOX_THREAD
const CARD = process.env.SANDBOX_CARD
const OWNER = process.env.SANDBOX_OWNER
const HERE = process.env.SANDBOX_HERE ?? 'same'
const MACHINES = [...new Set([...(OWNER ? [OWNER] : []), ...(process.env.SANDBOX_MACHINES ?? '').split(',').filter(Boolean)])]
const PROJECT = process.env.SANDBOX_PROJECT
const now = Date.now()
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString()
const problem = (code: number, message: string, data: Record<string, unknown>) => Object.assign(new Error(message), { rpc: { code, message, data: { problem: data } } })

const setUp = DEMO !== 'none'
const used = DEMO === 'used'
/** As instabox has them (`services/instabox.rs`). */
const SYSTEMS: SandboxSystemInfo[] = [{ system: 'standard', in_chats: true }, { system: 'omarchy', in_chats: true, without_service_sign_ins: true }, { system: 't3os', in_chats: true }, { system: 'android', min_cpus: 4, min_memory_mb: 8192 }, ...(process.env.SANDBOX_IPHONE ? [{ system: 'iphone' as const }] : [])]
const services: SandboxServiceInfo[] = [
  { id: 'boat', name: 'Boat', connected: setUp, ...(setUp ? { account: { label: 'sam@acme.example', plan: 'Starter' } } : {}) },
  { id: 'instabox', name: 'instabox', connects_in_browser: true, connected: used, ...(used ? { account: { label: 'Acme workspace' } } : {}), ...(process.env.SANDBOX_PROBLEM === 'key' ? { problem: KEY_REFUSED } : {}), ...(process.env.SANDBOX_OLD ? {} : { systems: SYSTEMS }) },
]
connectThere(services)
if (process.env.SANDBOX_CONNECTED) for (const service of services) service.connected = process.env.SANDBOX_CONNECTED === 'both'
/** `SANDBOX_ONLY=instabox`: the person uses that one service, and their threads with it. */
const ONLY = process.env.SANDBOX_ONLY
if (ONLY) for (const service of services) service.connected = service.id === ONLY
if (process.env.SANDBOX_LEFT) Object.assign(services[0]!, { connected: process.env.SANDBOX_LEFT === 'other', problem: leftAt })
const KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'GROQ_API_KEY', 'MISTRAL_API_KEY', 'OPENCODE_API_KEY']
const signedIn = DEMO === 'ready' || used
// `SANDBOX_AGY`: Antigravity too, `old` by a daemon that takes its key only, `plans` with a Google account that has several,
// `missing` where agy isn't installed.
const ANTIGRAVITY: SandboxSignIn = { agent: 'antigravity', status: 'signed_out', methods: process.env.SANDBOX_AGY === 'old' ? ['api_key'] : ['browser', 'api_key'], key_variables: ['GEMINI_API_KEY'] }
const signIns: SandboxSignIn[] = [
  { agent: 'claude-code', status: signedIn ? 'signed_in' : 'signed_out', methods: ['browser', 'setup_token', 'api_key'], key_variables: ['ANTHROPIC_API_KEY'], ...(signedIn ? { source: { kind: 'browser' }, expires_at: new Date(now + 340 * 86_400_000).toISOString() } : {}) },
  { agent: 'codex', status: used ? 'signed_in' : 'signed_out', methods: ['account', 'api_key'], key_variables: ['OPENAI_API_KEY'], ...(used ? { source: { kind: 'account', account: 'default' } } : {}) },
  { agent: 'cursor', status: 'signed_out', methods: ['api_key'], key_variables: ['CURSOR_API_KEY', 'XAI_API_KEY'] },
  { agent: 'opencode', status: used ? 'signed_in' : 'signed_out', methods: ['api_key'], key_variables: KEYS, ...(used ? { source: { kind: 'api_key', variable: 'OPENROUTER_API_KEY' } } : {}) },
  { agent: 'pi', status: 'signed_out', methods: ['api_key'], key_variables: KEYS },
  ...(process.env.SANDBOX_AGY ? [ANTIGRAVITY] : []),
]
let github = { enabled: process.env.SANDBOX_GITHUB !== 'off', setting: process.env.SANDBOX_GITHUB !== 'off', host: 'github.com', source: 'gh' as 'gh' | 'token' }

const members = ['web', 'api'].map((name) => ({ path: name, name, status: 'ok', repo: { root_commit: `${name}0` } }))
const projects = [
  { id: 'web', name: 'acme-web', path: '/fixture/acme-web', is_git: !PROJECT, repo: PROJECT ? null : { root_commit: 'a1' }, ...(PROJECT === 'group' ? { kind: 'group', members } : {}), created_at: ago(9000), updated_at: ago(1) },
  { id: 'api', name: 'acme-api', path: '/fixture/acme-api', is_git: true, repo: { root_commit: 'b2' }, created_at: ago(9000), updated_at: ago(40) },
  ...(process.env.SANDBOX_GROUP_TOO ? [{ id: 'repos', name: 'Acme repos', path: '/fixture/acme', is_git: false, repo: null, kind: 'group', members, created_at: ago(9000), updated_at: ago(60) }] : []),
]
const thread = (id: string, project: string, title: string, minutes: number, patch: Record<string, unknown> = {}) => ({
  id, project_id: project, title, provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'full-access', status: 'idle', cwd: `/fixture/${id}`, pinned: false,
  created_at: ago(minutes + 60), updated_at: ago(minutes), last_seq: 8, ...patch,
}) as unknown as Thread
/** `i3` was renamed at the service. `SANDBOX_NAMES=long` for a project with a long name. */
const BOX_NAMES: Record<string, string> = process.env.SANDBOX_NAMES === 'long' ? { b1: 'acme-marketing-website-and-shop-1', b2: 'acme-marketing-website-and-shop-2', b4: 'acme-marketing-website-and-shop-3', i1: 'acme-marketing-website-and-shop-4', i2: 'acme-marketing-website-and-shop-5' } : { b1: 'acme-web-1', b2: 'acme-web-2', b3: 'acme-api-1', b4: 'acme-web-3', i1: 'acme-web-4', i2: 'acme-web-5', i3: 'coupon-lab' }
const box = (service: string, stage: string, minutes: number, box_id: string | null, patch: Record<string, unknown> = {}) => ({ service, box_id, ...(box_id ? { name: BOX_NAMES[box_id] } : {}), checkout: '/home/sandbox/project', state: stage === 'asleep' ? 'asleep' : 'awake', stage, since: ago(minutes), ...patch })
const NO_CAPACITY = { kind: 'offline', subject: 'sandbox_no_capacity', title: 'Boat has no free sandbox right now', hint: 'Try again in a few minutes.', detail: '503 capacity_exhausted: region eu-1' }
const threads: Thread[] = !used ? [thread('local', 'web', 'Tidy the release notes', 90)] : [
  thread('approve', 'web', 'Add coupon codes to the checkout', 3, { status: 'awaiting-approval', sandbox: box('boat', 'working', 3, 'b1', { size: 'm' }) }),
  thread('failed', 'api', 'Rate limit the public endpoints', 6, { sandbox: box(process.env.SANDBOX_PROBLEM === 'key' ? 'instabox' : 'boat', 'failed', 6, null, { checkout: null, state: 'gone', problem: failedProblem(NO_CAPACITY) }) }),
  thread('done', 'web', 'Fix the totals when a percentage coupon and free shipping are used on the same order in the old checkout', 21, { sandbox: box('instabox', 'idle', 21, 'i1', { size: '4x8' }) }),
  thread('starting', 'web', 'Move the image pipeline to workers', 1, { status: CARD ? 'awaiting-approval' : 'idle', sandbox: box('boat', 'starting', 1, 'b2', { step: process.env.SANDBOX_STEP ?? 'copying_project', state: 'starting', slow_start: !!AT, ...progress() }) }),
  thread('shared-1', 'web', 'Port the settings page', 14, { status: 'running', sandbox: box('instabox', 'working', 14, 'i2', { size: '8x16' }) }),
  thread('shared-2', 'web', 'Write tests for the settings page', 9, { status: 'running', provider: { kind: 'codex', instance: 'default' }, sandbox: box('instabox', 'working', 9, 'i2', { size: '8x16' }) }),
  thread('asleep', 'api', 'Explain the billing webhooks', 200, { sandbox: box('boat', 'asleep', 200, 'b3') }),
  thread('asleep-pay', 'web', 'Fix the totals with a coupon', 700, { sandbox: box('instabox', 'asleep', 700, 'i3', { size: '4x8', ...(process.env.SANDBOX_SYSTEM ? { system: process.env.SANDBOX_SYSTEM } : {}) }) }),
  thread('asleep-web', 'web', 'Try the new router', 1500, { sandbox: box('boat', 'asleep', 1500, 'b4', { size: 's' }) }),
  ...(OPEN === 'lost' ? [thread('lost', 'web', 'Cache the product images', 5, { sandbox: box('boat', 'deleted', 5, null, { checkout: null, state: 'gone' }) })] : []),
  thread('local', 'web', 'Tidy the release notes', 90),
  ...(OPEN === ENDED ? [thread(ENDED, 'web', 'Paginate the order history', 2, { status: 'failed', sandbox: box('boat', 'idle', 2, 'b9') })] : []),
  ...(process.env.SANDBOX_AGENTS || OPEN === LEAD ? [leadThread] : []),
]
if (process.env.SANDBOX_ALONE) threads.splice(0, threads.length, ...threads.filter((item) => !item.sandbox))
if (ONLY) threads.splice(0, threads.length, ...threads.filter((item) => !item.sandbox || item.sandbox.service === ONLY))
let template = used && !ONLY
/** `sandboxes.list` of the machine that keeps the threads. */
function listBoxes() {
  if (process.env.SANDBOX_LIST === 'fails') throw problem(-32010, 'refused', { kind: 'internal', detail: 'database is locked' })
  const every = [...threads, ...(threads.includes(leadThread) ? agentThreads() : [])]
  const sized = (service: string, id: string | undefined) => { const one = SIZES[service]?.find((item) => (item as { id: string }).id === id) as { cpus: number; memory_mb: number } | undefined; return one ? { cpus: one.cpus, memory_mb: one.memory_mb } : {} }
  const items = sandboxesOfThreads(every, known).map((item) => ({ ...item, ...sized(item.service, every.find((one) => one.sandbox?.box_id === item.box_id)?.sandbox?.size ?? undefined), project_name: projects.find((one) => one.id === item.project_id)?.name, cost: costOfBox(item.box_id) }))
  return { sandboxes: [...listAhead(sized), ...items, ...(template ? [{ box_id: 'b0', name: 'acme-web-template', service: process.env.SANDBOX_ALONE ? 'instabox' : 'boat', project_id: 'web', project_name: 'acme-web', prepared: true, state: 'asleep', cpus: 4, memory_mb: 8192, used_by: [], cost: costOfBox('b0'), created_at: ago(12_000) }] : [])] }
}
/** The threads in the sandbox of `id` become `patch`. */
const moveBox = (id: string, patch: Record<string, unknown>) => { const box_id = known(id)?.sandbox?.box_id; for (const item of threads) if (box_id && item.sandbox?.box_id === box_id) item.sandbox = { ...item.sandbox, ...patch } as Thread['sandbox'] }
/** The threads a list leaves out: agents another chat started. */
function progress() {
  const [done, total] = (process.env.SANDBOX_PROGRESS ?? '').split('/').map(Number)
  return total ? { progress: { done, total } } : {}
}
const waits = ['Resize images in a worker instead of the request, and keep the old URLs working.', 'Then add a test for the largest image we accept.', 'And log how long each resize takes.']
const known = (id: string) => threads.find((item) => item.id === id) ?? agentThreads().find((item) => item.id === id)
const queue: Record<string, { id: string; thread_id: string; message: unknown }[]> = {
  failed: [{ id: 'q-failed', thread_id: 'failed', message: { parts: [{ type: 'text', text: 'Add a rate limit of 60 requests a minute to every public endpoint, with a clear error.' }] } }],
  starting: waits.slice(0, Number(process.env.SANDBOX_QUEUED ?? 1)).map((text, n) => ({ id: n ? `q-starting-${n}` : 'q-starting', thread_id: 'starting', message: { parts: [{ type: 'text', text }] } })),
}
const cards: Record<string, unknown[]> = {
  starting: CARD === 'limit' ? [limitCard('starting')] : CARD === 'env' ? [{ id: 'card', thread_id: 'starting', turn_id: '00000000-0000-0000-0000-000000000000', tool_name: 'kybern_sandbox_env_files', summary: 'Copy env files to Boat?', created_at: ago(1), input: { project_id: 'web', project_name: 'acme-web', service: 'boat', service_name: 'Boat', env_files: [{ path: '.env', size: 812, allowed: false }, { path: 'apps/web/.env.local', size: 240, allowed: false }] } }]
    : CARD === 'setup' ? [{ id: 'card', thread_id: 'starting', turn_id: '00000000-0000-0000-0000-000000000000', tool_name: 'kybern_sandbox_setup', summary: 'Setup steps', created_at: ago(1), input: { project_id: 'web', project_name: 'acme-web', steps: [{ name: 'Install packages', run: 'pnpm install --frozen-lockfile' }, { name: 'Start the database', run: 'docker compose up -d postgres && pnpm db:migrate' }, { name: 'Build the shared code', run: 'pnpm --filter @acme/shared build' }] } }] : [],
}
const talk = (id: string) => (id === LEAD ? leadTalk() : queue[id] ? [] : [
  { role: 'user', id: `${id}-u`, turn_id: `${id}-t`, seq: 1, at: ago(12), message: { parts: [{ type: 'text', text: known(id)?.title ?? 'Hello' }] } },
  { role: 'assistant', id: `${id}-a`, turn_id: `${id}-t`, seq: 3, at: ago(10), origin: { kind: 'root' }, text: process.env.SANDBOX_SAYS ?? 'Stripe calls the webhook after every charge. The handler checks the signature, stores the event and answers at once; a job then updates the order. I wrote this down in `docs/billing.md`.', complete: true },
  { role: 'turn_summary', turn_id: `${id}-t`, seq: 5, at: ago(9), stop_reason: 'end_turn', usage: { input_tokens: 1200, output_tokens: 600, cache_read_tokens: 0, cache_write_tokens: 0 }, duration_ms: 96000, terminal_message_id: `${id}-a`, ...(id === ENDED ? endedTurn : {}) },
  ...noticesOf(id),
].filter((item) => id !== ENDED || item.role !== 'assistant'))

const provider = (kind: ProviderKind, display_name: string): ProviderStatus => ({ kind, display_name, available: true, supported_permission_modes: ['supervised', 'full-access'], supports_fork: true, supports_steering: true, models: [{ id: 'claude-opus-5-6', display_name: 'Claude Opus 5.6', is_default: true }] }) as unknown as ProviderStatus
/** `SANDBOX_HOME=busy`: a computer with several accounts, Antigravity and Grok Build, and pi not installed; a sandbox reported
 *  Codex's models. `SANDBOX_AGENT` is the agent the new thread had on the computer. */
const BUSY = process.env.SANDBOX_HOME === 'busy'
const claudeModels = [{ id: 'claude-opus-5-6', display_name: 'Claude Opus 5.6', is_default: true, efforts: ['low', 'medium', 'high', 'max'], default_effort: 'high' }, { id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high'], default_effort: 'medium' }, { id: 'claude-haiku-5-5', display_name: 'Claude Haiku 5.5' }]
/** With `REMOTE_MORE` the projects have pull requests and the agents their own programs, as on a real computer. */
const pull = (number: number, title: string, head: string) => ({ number, title, head, base: 'main', state: 'OPEN', is_draft: false, author: 'sam', url: `https://github.com/acme/web/pull/${number}`, updated_at: ago(number) })
const providers = BUSY
  ? [{ ...provider('claude-code', 'Claude Code'), models: claudeModels }, provider('codex', 'Codex'), { ...provider('cursor', 'Grok Build'), models: [{ id: 'grok-build-2', display_name: 'Grok Build 2', is_default: true }] }, provider('opencode', 'OpenCode'), { ...provider('pi', 'pi'), available: false, models: [], supported_permission_modes: [] }, { ...provider('antigravity', 'Antigravity'), models: [{ id: 'gemini-3.5-pro', display_name: 'Gemini 3.5 Pro', is_default: true }] }] as ProviderStatus[]
  : [provider('claude-code', 'Claude Code'), provider('codex', 'Codex'), provider('cursor', 'Grok Build'), provider('opencode', 'OpenCode'), provider('pi', 'Pi')]
const account = (kind: string, instance: string, name: string, email: string, plan: string, is_default: boolean) => ({ provider: { kind, instance }, name, status: 'signed_in', is_default, projects: [], managed: instance !== 'default', can_sign_out: false, identity: { email, plan }, key: `${kind}:${email}` })
const accounts = [account('claude-code', 'default', 'CLI account', 'sam@hey.example', 'Max', true), account('codex', 'default', 'CLI account', 'sam@hey.example', 'Plus', true), account('codex', 'work', 'Work', 'sam@acme.example', 'Business', false),
  ...(BUSY ? [account('claude-code', 'beme', 'BeMe Claude', 'sam@beme.example', 'Team', false), ...['Personal', 'Studio', 'Lab'].map((name, i) => account('antigravity', i ? name.toLowerCase() : 'default', i ? name : 'CLI account', `${name.toLowerCase()}@hey.example`, 'Pro', !i))] : [])]
for (const item of threads) if (process.env.SANDBOX_CHOSEN && item.sandbox) Object.assign(item.sandbox, { sign_in: process.env.SANDBOX_CHOSEN })
if (BUSY) Object.assign(signIns.find((item) => item.agent === 'codex')!, { models: [{ id: 'gpt-5.6-codex', display_name: 'GPT-5.6 Codex', efforts: ['low', 'medium', 'high'], default_effort: 'medium' }, { id: 'gpt-5.6-mini', display_name: 'GPT-5.6 mini' }], default_model: 'gpt-5.6-codex' })
const settings: Record<string, unknown> = {
  default_provider: 'claude-code', default_permission_mode: 'full-access', worktrees_default: false, generate_titles: true, notifications: false, auto_update_harnesses: false, check_harness_versions: false, auto_update_daemon: false,
  providers: {}, background: { session_idle_minutes: 10, max_idle_sessions: 4, terminal_idle_minutes: 60, daemon_idle_exit_minutes: 0, save_power_on_battery: false }, access: { tailscale: false }, computer_use: { enabled: false, foreground: 'ask', show_cursor: false },
  orchestration: { max_active_children: 4, lead_max_children: 6, max_depth: 2, lead_autonomy: 'propose_large', lead_workspace: 'shared', lead_push_without_asking: false, rotation_budget_tokens: 200000 }, tell_agents_about_kybern: true, sandboxes: { enabled: true, monthly_limit: monthlyLimit }, mcp_gateway: { enabled: process.env.SANDBOX_GATEWAY !== 'off', servers: {} },
}
if (process.env.SANDBOX_AGENT) settings.default_provider = process.env.SANDBOX_AGENT
const size = (id: string, cpus: number, gb: number, price: number, isDefault = false) => ({ id, cpus, memory_mb: gb * 1024, price_micros_per_hour: price, currency: 'USD', ...(isDefault ? { default: true } : {}) })
/** Each service's own, with what they cost there. */
const NO_MAC = { kind: 'not_found' as const, subject: 'sandbox_no_mac', title: 'Save a Mac with Xcode at instabox first', hint: 'Kybern starts iPhones from it.', action: { id: 'install_tool', label: 'Show how', params: { tool: 'mac-with-xcode' } } }
const SIZES: Record<string, object[]> = {
  boat: [size('s', 2, 4, 18_000), size('m', 4, 8, 36_000, true)],
  instabox: [size('2x4', 2, 4, 17_000), size('4x8', 4, 8, 34_000, true), size('8x16', 8, 16, 68_000), size('16x32', 16, 32, 136_000)],
}

const task = { id: 'task', key: 'WEB-7', scope: 'project', project_id: 'web', title: 'Paginate the order list', body: '', status: 'todo', priority: 'high', rank: 1, note_ids: [], runs: [], revision: 1, created_at: ago(300), updated_at: ago(30), status_changed_at: ago(30) }

const shared = (id: string) => { const every = [...threads, ...agentThreads()], own = every.find((item) => item.id === id)?.sandbox?.box_id; return own ? every.filter((item) => item.sandbox?.box_id === own).map((item) => item.id) : [] }
let permission = 'ask'
/** `SANDBOX_ENV_FILES=1`: the project's env files, answered once (`.env` copied). */
let envCopied = ['.env']
/** `SANDBOX_ENV_FILES=ask`: nobody decided about them yet. */
let envDecided = process.env.SANDBOX_ENV_FILES !== 'ask'
const envFiles = () => (process.env.SANDBOX_ENV_FILES ? [{ path: '.env', size: 812 }, { path: '.env.production', size: 1204 }, { path: 'apps/web/.env.local', size: 240 }].map((file) => ({ ...file, allowed: envCopied.includes(file.path) })) : [])
const projectSandboxes = (p: Record<string, any>) => ({ project_id: p.project_id, service: p.service, setup: { state: 'decided', steps: [] }, env_files: envFiles(), env_files_decided: envDecided, agents: permission })
const TOOLS: [string, object][] = [['github', { type: 'http', url: 'https://api.githubcopilot.example/mcp' }], ['files', { type: 'stdio', command: 'npx', args: ['-y', '@acme/files-mcp', '~/Documents'] }], ['staging-logs', { type: 'http', url: 'http://10.0.0.12:7700/mcp' }]]
let flow: SandboxSignInFlow | null = null
const subscriptions: string[] = []
/** Every socket's subscriptions, with the thread each follows (none: the stream of every thread). */
const sockets = new Map<{ send: (data: string) => unknown }, Map<string, string | undefined>>()
let eventSeq = 8
let connecting: SandboxConnectFlow | null = null
/** What the daemon says when a connection in the browser fails (`sandbox/services/browser.rs`). */
const CONNECT_PROBLEMS: Record<string, Record<string, unknown>> = {
  denied: { kind: 'permission', title: 'Access was denied at instabox', hint: 'Start again and choose Approve on the page.', detail: 'access_denied' },
  expired: { kind: 'signed_out', title: 'The request at instabox expired', hint: 'Start again and approve it in the browser.', detail: 'expired_token' },
  limited: { kind: 'permission', title: 'Kybern needs more access at instabox', hint: 'It has to be allowed to delete machines. Start again and leave every permission on the page ticked.', detail: 'The approved key can\'t delete machines.' },
  offline: { kind: 'offline', title: 'instabox can\'t be reached', hint: 'Check your connection, then try again.', detail: 'instabox didn\'t answer: error sending request: connection refused' },
}
const seen = (item: SandboxSignIn) => withServices(item, services, !github.setting)
const signIn = (agent: string, patch: Partial<SandboxSignIn>) => seen(Object.assign(signIns.find((item) => item.agent === agent)!, patch))

/** What the daemon the app is at has itself, while another machine keeps the threads. */
const servicesHere = (): SandboxServiceInfo[] => HERE === 'same' ? services
  : services.map((service) => (HERE === 'split' && service.id === 'boat' ? service : { ...service, connected: false, account: undefined, problem: undefined }))
const servicesThere = (): SandboxServiceInfo[] => (HERE === 'split' ? services.map((service) => (service.id === 'boat' ? { ...service, connected: false, account: undefined } : service)) : services)
const signInsHere = (): SandboxSignIn[] => (HERE === 'same' ? signIns : signIns.map((item) => ({ ...item, status: 'signed_out', source: undefined, expires_at: undefined })))

const claudeCode = (code: string, step: (patch: Partial<SandboxSignInFlow>) => void) => { if (code === 'wrong') step({ code_rejected: true }); else { step({ phase: 'checking' }); setTimeout(() => step({ phase: 'signed_in' }), 600) } return flow }

/** The daemon the person is at, or another computer's (`self`), which answers from the same made-up data. `keeps`: it keeps the threads. */
const serve = (self: { id: string; projects: object[]; away?: boolean; keeps: boolean }) => Bun.serve<object>({ port: 0, hostname: '127.0.0.1', fetch(req, s) { return new URL(req.url).pathname.endsWith('/ws') && s.upgrade(req, { data: {} }) ? undefined : new Response('Sandboxes fixture', { status: 404 }) }, websocket: {
  message(ws, raw) {
    const request = JSON.parse(String(raw)) as { id: number; method: string; params: Record<string, any> }
    const p = request.params
    const notify = (method: string, params: unknown) => ws.send(JSON.stringify({ jsonrpc: '2.0', method, params }))
    const step = (patch: Partial<SandboxSignInFlow>) => { flow = { ...flow!, ...patch }; if (patch.phase === 'signed_in' && flow.agent === 'antigravity') signIn(flow.agent, { status: 'signed_in', source: { kind: 'browser', account: 'sam@acme.example' } }); else if (patch.phase === 'signed_in') signIn(flow.agent, { status: 'signed_in', source: { kind: 'browser' }, expires_at: new Date(now + 365 * 86_400_000).toISOString() }); notify('sandbox.sign_ins.changed', flow) }
    const handlers: Record<string, () => unknown> = {
      'daemon.info': () => ({ protocol_version: PROTOCOL_VERSION, environment_id: self.id, machine_id: self.id, hostname: self.id, version: '0.35.1', os: 'linux', arch: 'x86_64', features: self.away || (process.env.SANDBOX_OFF && !(OWNER && self.keeps)) ? ['network.v1'] : ['network.v1', 'sandboxes.v1', 'mcp.gateway.v1', ...(process.env.SANDBOX_OLD ? [] : ['sandbox.sign_in_choice.v1', 'sandboxes.groups.v1', 'sandboxes.ahead.v1', 'sandbox.systems.v1']), ...(process.env.SANDBOX_NO_LIST ? [] : ['sandboxes.list.v1'])], data_dir: '/fixture', scopes: [] }),
      'projects.list': () => ({ projects: self.projects }),
      'threads.list': () => (!self.keeps ? { threads: [] } : p.in_sandbox ? { threads: [...threads, ...agentThreads()].filter((one) => one.sandbox) } : p.parent_thread_id ? { threads: agentChildren(p.parent_thread_id) } : { threads, activity: threads.includes(leadThread) ? [{ thread_id: LEAD, active_agents: 0, active_children: 4 }] : [] }),
      'threads.get': () => ({ thread: known(p.thread_id), transcript: talk(p.thread_id), pending_approvals: p.thread_id === LEAD ? leadCards() : cards[p.thread_id] ?? [], next_before_seq: null }),
      'events.range': () => ({ events: [], has_more: false }),
      'threads.target.get': () => ({ target: { provider: known(p.thread_id)?.provider }, account_override: false, effective_permission_mode: 'full-access' }),
      'threads.messages.list': () => ({ messages: [] }), 'events.subscribe': () => { const subscription_id = `${self.id}-${subscriptions.length}`; subscriptions.push(subscription_id); if (!sockets.has(ws)) sockets.set(ws, new Map()); sockets.get(ws)!.set(subscription_id, p.thread_id); return { subscription_id, head_seq: 8, replay_ready: true } },
      'tasks.list': () => ({ tasks: [] }), 'tasks.items.list': () => ({ tasks: process.env.SANDBOX_TASK ? [task] : [] }), 'notes.list': () => ({ notes: [] }), 'terminals.list': () => ({ terminals: [] }), 'spaces.list': () => ({ spaces: [] }), 'outbox.list': () => ({ items: [] }),
      'queue.list': () => ({ messages: queue[p.thread_id] ?? [] }),
      'queue.add': () => { if (process.env.SANDBOX_SENT) writeFileSync(process.env.SANDBOX_SENT, p.message.parts[0].text); return {} },
      'settings.get': () => settings, 'settings.update': () => Object.assign(settings, p.settings),
      'providers.list': () => ({ providers: process.env.REMOTE_MORE ? providers.map((item) => ({ ...item, binary_path: `/usr/bin/${item.kind}` })) : providers }), 'providers.accounts.list': () => ({ accounts: accounts.filter((item) => !p.kind || item.provider.kind === p.kind) }), 'providers.accounts.catalog': () => providers[0], 'usage.limits': () => ({ providers: [], accounts: [] }),
      'git.branches': () => ({ current: 'main', branches: [{ name: 'main', is_current: true, remote: false }, { name: 'next', is_current: false, remote: false }] }),
      'approvals.list': () => ({ approvals: self.keeps ? agentRequests() : [] }),
      'approvals.respond': () => {
        answerLimit(p)
        const agent = answerAgentRequest(p.approval_id)
        if (agent) {
          const at = new Date().toISOString()
          const events = [{ kind: 'approval_resolved', approval_id: p.approval_id, decision: p.decision ?? 'approve' }, { kind: 'thread_updated', thread: agent }].map((event) => ({ seq: ++eventSeq, thread_id: agent.id, turn_id: null, at, ...event }))
          for (const [socket, subs] of sockets) for (const [subscription_id, thread] of subs) if (!thread || thread === agent.id) for (const event of events) socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { subscription_id, event } }))
          notify('threads.changed', {})
        }
        return {}
      },
      ...costHandlers(p, () => settings, known, (thread) => { eventSeq++; for (const subscription_id of subscriptions.filter((id) => id.startsWith(`${self.id}-`))) notify('event', { subscription_id, event: { seq: eventSeq, thread_id: thread.id, turn_id: null, at: new Date().toISOString(), kind: 'thread_updated', thread: { ...thread, sandbox: thread.sandbox && { ...thread.sandbox } } } }); notify('threads.changed', {}) }),
      ...workHandlers(p),
      ...aheadHandlers({ ...p, daemon: self.id }, notify, problem, { asks: () => !envDecided }),
      'sandboxes.rename': () => { if (!renameAhead(p.box_id, p.name)) for (const item of threads) if (item.sandbox?.box_id === p.box_id) item.sandbox = { ...item.sandbox!, name: p.name } as Thread['sandbox']; notify('sandboxes.changed', {}); return { name: p.name } },
      'threads.create': () => { if (process.env.SANDBOX_SENT) writeFileSync(process.env.SANDBOX_SENT, JSON.stringify({ ...p, daemon: self.id })); return { thread: { ...thread(p.thread_id, p.project_id, 'New thread', 0), sandbox: p.sandbox ? box(p.sandbox.service, 'starting', 0, null, { state: 'starting', ...(p.sandbox.sign_in ? { sign_in: p.sandbox.sign_in } : {}) }) : null } } },
      'sandboxes.agents.get': () => agentsSummary(p.thread_id),
      'sandboxes.agents.stop': () => { const stopped = stopAgents(); notify('sandboxes.agents.changed', agentsSummary(p.thread_id)); return stopped },
      'sandboxes.project.get': () => projectSandboxes(p), 'sandboxes.project.update': () => { if (p.agents) permission = p.agents; if (p.env_files) { envCopied = p.env_files; envDecided = true } return projectSandboxes(p) },
      'mcp.servers.list': () => ({ enabled: true, machine_name: 'laptop', servers: TOOLS.map(([name, transport]) => ({ name, status: 'connected', server: { transport } })) }),
      'sandboxes.services.list': () => ({ services: !OWNER ? services : self.keeps ? servicesThere() : servicesHere() }), 'sandboxes.sizes': () => { if (p.system === 'iphone') { if (process.env.SANDBOX_IPHONE === 'no-mac') throw problem(-32010, 'no mac', NO_MAC); return { sizes: [{ id: 'mac-6x12', cpus: 6, memory_mb: 12288, price_micros_per_hour: 1_200_000, currency: 'USD', default: true }] } } if (process.env.SANDBOX_SIZES === 'none') throw problem(-32010, 'no sizes', { kind: 'offline', subject: 'sandbox_unreachable', title: 'Boat can\'t be reached' }); return { sizes: SIZES[p.service] } },
      'sandboxes.services.connect': () => {
        const service = services.find((item) => item.id === p.service)!
        if (String(p.api_key).startsWith('bad')) throw problem(-32010, `${service.name} refused the API key`, { kind: 'signed_out', subject: 'sandbox_key_refused', title: `${service.name} refused the API key`, hint: 'Add a new key in Settings → Sandboxes.', detail: 'HTTP 401 {"error":"invalid_api_key"}' })
        Object.assign(service, { connected: true, account: { label: 'sam@acme.example', plan: 'Starter' } })
        return { service }
      },
      'sandboxes.connect.start': () => {
        const end = process.env.SANDBOX_CONNECT ?? 'ok'
        const move = (after: number, patch: Partial<SandboxConnectFlow>) => setTimeout(() => { if (connecting?.phase === 'canceled') return; connecting = { ...connecting!, page: undefined, code: undefined, ...patch }; notify('sandboxes.connect.changed', connecting) }, after)
        connecting = { id: `connect-${Date.now()}`, service: p.service, phase: 'starting', expires_at: new Date(Date.now() + 86_400_000).toISOString() }
        if (end !== 'offline') move(300, { phase: 'waiting', page: 'about:blank#claim', code: 'KFXR-7Q2M' })
        const failed = CONNECT_PROBLEMS[end]
        if (failed) move(1500, { phase: 'failed', problem: { subject: 'sandbox_sign_in', ...failed } as never })
        if (end === 'ok' || end === 'checking') move(4000, { phase: 'checking' })
        if (end === 'ok') setTimeout(() => { Object.assign(services[1]!, { connected: true, problem: undefined, account: { label: 'sam@acme.example', plan: 'Pro, up to 20 sandboxes in all' } }); move(0, { phase: 'connected', connected: services[1] }) }, 4600)
        return connecting
      },
      'sandboxes.connect.get': () => connecting,
      'sandboxes.connect.cancel': () => { connecting = { ...connecting!, phase: 'canceled' }; if (process.env.SANDBOX_SENT) writeFileSync(process.env.SANDBOX_SENT, connecting.id); return connecting },
      'sandboxes.services.disconnect': () => {
        const there = threads.filter((item) => item.sandbox?.service === p.service && item.sandbox?.box_id).map((item) => item.id)
        if (there.length && !p.leave_boxes) return { disconnected: false, threads: there, prepared: 1 }
        Object.assign(services.find((item) => item.id === p.service)!, { connected: false, account: undefined })
        return { disconnected: true, prepared: 0 }
      },
      'sandbox.sign_ins.list': () => ({ sign_ins: (OWNER && !self.keeps ? signInsHere() : signIns).map(seen) }),
      'sandbox.sign_ins.prefer': () => signIn(p.agent, { prefer: p.prefer }),
      'threads.send': () => { if (process.env.SANDBOX_SENT) writeFileSync(process.env.SANDBOX_SENT, JSON.stringify({ prefer: signIns.find((item) => item.agent === 'claude-code')!.prefer, text: p.message.parts[0].text })); return {} },
      'sandbox.sign_ins.set_key': () => {
        if (process.env.SANDBOX_SIGNED) writeFileSync(process.env.SANDBOX_SIGNED, JSON.stringify({ daemon: self.id, agent: p.agent }))
        if (!String(p.key).startsWith('sk-ant-oat')) return signIn(p.agent, { status: 'signed_in', source: { kind: 'api_key', variable: p.variable ?? signIns.find((item) => item.agent === p.agent)!.key_variables![0]! } })
        if (p.key.length < 30) throw problem(-32602, 'not the whole token', { kind: 'invalid_input', subject: 'sandbox_sign_in', title: 'That isn\'t the whole Claude token', hint: 'Copy all of it from where claude setup-token printed it, and paste it again.' })
        return signIn(p.agent, { status: 'signed_in', source: { kind: 'setup_token' }, expires_at: undefined })
      },
      'sandbox.sign_ins.use_account': () => signIn(p.agent, { status: 'signed_in', source: { kind: 'account', account: p.account ?? 'default' } }),
      'sandbox.sign_ins.remove': () => signIn(p.agent, { status: 'signed_out', source: undefined, expires_at: undefined }),
      'sandbox.sign_ins.start': () => {
        if (p.agent === 'antigravity' && process.env.SANDBOX_AGY === 'missing') throw problem(-32010, 'Antigravity isn\'t installed', { kind: 'tool_missing', subject: 'agy', title: 'Install Antigravity', hint: 'Antigravity isn\'t installed on this computer, or Kybern can\'t find it.', detail: 'agy was not found on PATH', action: { id: 'install_tool', label: 'Install Antigravity', params: { tool: 'agy' } } })
        flow = { id: 'flow', agent: p.agent, phase: 'starting', expires_at: new Date(now + 600_000).toISOString() }
        if (p.agent === 'antigravity') { setTimeout(() => step({ phase: 'waiting', page: 'about:blank#google' }), 400); return flow }
        setTimeout(() => step({ phase: 'waiting', page: 'about:blank#code', local_page: 'about:blank#local' }), 400)
        if (process.env.SANDBOX_FLOW === 'fail') setTimeout(() => step({ phase: 'failed', problem: { kind: 'signed_out', subject: 'sandbox_sign_in', title: 'Claude didn’t confirm the sign-in', hint: 'The page may have been open too long.', detail: 'setup-token exited with status 1' } }), 1200)
        return flow
      },
      'sandbox.sign_ins.choose_plan': () => { step({ phase: 'checking', plans: undefined }); setTimeout(() => step({ phase: 'signed_in' }), 600); return flow },
      'sandbox.sign_ins.submit_code': () => {
        if (flow?.agent !== 'antigravity') return claudeCode(p.code, step)
        step({ phase: 'checking', page: undefined, code_rejected: undefined })
        const next = p.code === 'wrong' ? { phase: 'waiting' as const, page: 'about:blank#google-again', code_rejected: true } : process.env.SANDBOX_AGY === 'plans' ? { phase: 'choosing' as const, plans: ['Google AI Pro', 'Gemini Enterprise Standard'] } : { phase: 'signed_in' as const }
        setTimeout(() => step(next), 400)
        return flow
      },
      'sandbox.sign_ins.cancel': () => ({ ...flow, phase: 'canceled' }),
      'sandbox.github.get': () => github, 'sandbox.github.set': () => (p.project_id ? { ...github, setting: true, ...(p.enabled == null ? {} : { project_setting: p.enabled, enabled: p.enabled }) } : (github = { ...github, enabled: p.enabled, setting: p.enabled })), 'sandbox.github.set_token': () => (github = { ...github, enabled: true, source: 'token' }), 'sandbox.github.remove_token': () => (github = { ...github, source: 'gh' }),
      'sandbox.get': () => ({ threads: shared(p.thread_id), unsaved: [], ...lostWith(p.thread_id), ...unsavedWith(p.thread_id) }), 'sandboxes.list': () => (self.keeps ? listBoxes() : { sandboxes: [] }), 'sandboxes.prepared.delete': () => { template = false; notify('sandboxes.changed', {}); return {} },
      'sandbox.sleep': () => { moveBox(p.thread_id, { stage: 'asleep', state: 'asleep' }); notify('sandboxes.changed', {}); return {} },
      'sandbox.delete': () => { if (process.env.SANDBOX_SENT) writeFileSync(process.env.SANDBOX_SENT, JSON.stringify(p)); const done = deleteBox(p); moveBox(p.thread_id, { stage: 'deleted', state: 'gone' }); notify('sandboxes.changed', {}); return done }, 'projects.remove': () => projectHasBoxes(threads.filter((item) => item.project_id === p.project_id)), 'sandbox.check_out': () => ({ path: '/fixture/worktrees/router', branch: 'kybern/try-the-new-router' }),
      ...(process.env.REMOTE_MORE ? { 'git.status': () => ({ is_git: true, branch: 'notes', pull_request: pull(41, 'Tidy the release notes', 'notes') }), 'github.pr.list': () => ({ pull_requests: [pull(44, 'Port the settings page', 'settings'), pull(43, 'Coupons at the checkout', 'coupons'), pull(41, 'Tidy the release notes', 'notes')] }) } : {}),
    }
    const handler = handlers[request.method]
    const answer = (body: object) => ws.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...body }))
    if (!handler) { answer({ error: { code: -32601, message: 'method not found' } }); return }
    try { answer({ result: handler() }) } catch (error) { answer({ error: (error as { rpc?: object }).rpc ?? { code: -32000, message: 'fixture' } }) }
  },
} })

// `SANDBOX_ONLY_THERE=api`: this computer doesn't have that project, and the others do.
const server = serve({ id: 'fixture', projects: projects.filter((project) => project.id !== process.env.SANDBOX_ONLY_THERE), keeps: !OWNER })
const others = [server]
if (MACHINES.length) {
  const NAMES: Record<string, string> = { studio: 'Studio PC', build: 'Build server', travel: 'Travel laptop', mini: 'Mac mini', rack: 'Rack 2', office: 'Office desktop', lab: 'Lab workstation' }
  const config = process.env.KYBERN_CLIENT_CONFIG_DIR!, credentials = process.env.KYBERN_GPUIX_CREDENTIALS_DIR!
  const there = projects.map((project) => ({ ...project, id: `${project.id}-there`, path: `/home/sam/code/${project.name}` }))
  const environments = MACHINES.map((id) => {
    const daemon = serve({ id, away: id !== OWNER, keeps: id === OWNER, projects: id === 'build' ? [] : id === OWNER ? projects.map((project) => ({ ...project, path: `/home/sam/code/${project.name}` })) : there })
    others.push(daemon)
    return { id, name: NAMES[id] ?? id, url: `ws://127.0.0.1:${daemon.port}/ws`, local: false }
  })
  mkdirSync(credentials, { recursive: true })
  for (const { id } of environments) writeFileSync(path.join(credentials, `${encodeURIComponent(id)}.token`), 'fixture', { mode: 0o600 })
  writeFileSync(path.join(config, 'environments.json'), JSON.stringify({ selected_id: 'local', environments }))
  // The app has seen its projects, so it is known there; then it goes away.
  if (MACHINES.includes('travel')) setTimeout(() => { others[1 + MACHINES.indexOf('travel')]!.stop(true) }, 4000)
}

process.env.KYBERN_URL = `ws://127.0.0.1:${server.port}/ws`
process.env.KYBERN_TOKEN = 'fixture'
if (OPEN) process.env.KYBERN_GPUIX_THREAD = OPEN
await import('../main.tsx')
process.stdin.on('end', () => { for (const daemon of others) daemon.stop(true); process.exit(0) })
