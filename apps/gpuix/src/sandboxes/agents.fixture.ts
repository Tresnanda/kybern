// Agents at work in sandboxes, for the sandboxes fixture: a chat ("Rebuild the checkout") whose five agents work in two
// sandboxes and whose sixth ended, and the two cards such a chat asks with. Made-up data only.
//
// `SANDBOX_AGENTS=unpriced|one|starting|settled|thirteen` changes what is there (`thirteen` agents in one sandbox); `SANDBOX_CARD=agents|pull|pull-short|phones|phone-sandbox|iphone-sandbox|phone-wake` puts a card in it.
import type { SandboxAgentsSummary, Thread } from '../../../../packages/kybern-client/src/types.ts'

const now = Date.now()
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString()
const KIND = process.env.SANDBOX_AGENTS ?? ''
const CARD = process.env.SANDBOX_CARD
export const LEAD = 'lead'

interface Agent { id: string; title: string; provider: string; model: string; box: string | null; service: string; minutes: number; parent?: string; asks?: boolean; done?: boolean; role?: string }
const all: Agent[] = [
  { id: 'agent-cart', title: 'Move the cart to the new API', provider: 'claude-code', model: 'claude-opus-5-6', box: 'box-heavy', service: 'boat', minutes: 14 },
  { id: 'agent-pay', title: 'Add Apple Pay and Google Pay', provider: 'codex', model: 'gpt-5.6', box: 'box-heavy', service: 'boat', minutes: 13, asks: true },
  { id: 'agent-coupons', title: 'Write tests for coupons', provider: 'claude-code', model: 'claude-opus-5-6', box: 'box-heavy', service: 'boat', minutes: 6, parent: 'agent-cart' },
  { id: 'agent-e2e', title: 'Run the browser tests on the old checkout and list what fails', provider: 'claude-code', model: 'claude-opus-5-6', box: 'box-tests', service: 'instabox', minutes: 9 },
  { id: 'agent-perf', title: 'Measure how fast the pages load', provider: 'opencode', model: 'claude-opus-5-6', box: 'box-tests', service: 'instabox', minutes: 4 },
  { id: 'agent-audit', title: 'List every place that reads the old cart', provider: 'claude-code', model: 'claude-opus-5-6', box: 'box-notes', service: 'boat', minutes: 22, done: true, role: 'research' },
]
/** `SANDBOX_ASKS=approval|question|three`: requests of the agents, answered in the lead chat; `env|env-none`: the project's env files card on it. */
const ASKS = process.env.SANDBOX_ASKS ?? ''
const asking: Record<string, string[]> = { approval: ['agent-pay'], question: ['agent-pay'], three: ['agent-pay', 'agent-e2e', 'agent-perf'] }
let agents = KIND === 'one' ? all.filter((agent) => ['agent-e2e', 'agent-audit'].includes(agent.id)) : KIND === 'thirteen' ? Array.from({ length: 13 }, (_, i): Agent => ({ id: `agent-${i + 1}`, title: `Part ${i + 1} of the checkout`, provider: 'claude-code', model: 'claude-opus-5-6', box: 'box-heavy', service: 'instabox', minutes: 90 - i })) : KIND === 'settled' ? all.map((agent) => ({ ...agent, done: true, asks: false })) : KIND === 'starting' ? all.map((agent) => (agent.done ? agent : { ...agent, box: null })) : all

if (ASKS) agents = agents.map((agent) => ({ ...agent, asks: (asking[ASKS] ?? []).includes(agent.id) }))

const box = (agent: Agent) => ({ service: agent.service, box_id: agent.box, ...(agent.box ? { name: NAME[agent.box] ?? 'acme-web-8', size: agent.service === 'boat' ? 'm' : agent.box === 'box-heavy' ? '16x32' : '4x8' } : {}), checkout: agent.box ? '/home/sandbox/project' : null, state: agent.done ? 'asleep' : agent.box ? 'awake' : 'starting', stage: agent.done ? 'asleep' : agent.box ? 'working' : 'starting', ...(agent.box ? {} : { step: 'creating_box' }), since: ago(agent.minutes) })
const child = (agent: Agent) => ({
  id: agent.id, project_id: 'web', title: agent.title, provider: { kind: agent.provider, instance: 'default' }, model: agent.model, permission_mode: 'supervised', cwd: `/fixture/${agent.id}`, pinned: false,
  status: agent.done ? 'idle' : agent.asks ? 'awaiting-approval' : 'running', created_at: ago(agent.minutes), updated_at: ago(1), last_seq: 4, parent_thread_id: agent.parent ?? LEAD, sandbox: box(agent),
  delegation: { task_id: `task-${agent.id}`, operation_id: `op-${agent.id}`, parent_thread_id: agent.parent ?? LEAD, depth: agent.parent ? 2 : 1, role: agent.role ?? 'implementation', workspace: 'sandbox', status: agent.done ? 'completed' : 'running', branch: `kybern/${agent.id}`, started_at: ago(agent.minutes), ...(agent.done ? { completed_at: ago(3) } : {}) },
}) as unknown as Thread

/** Every agent, and those a chat started itself. */
export const agentThreads = (): Thread[] => agents.map(child)
export const agentChildren = (parent: string): Thread[] => agentThreads().filter((thread) => thread.parent_thread_id === parent)

const NAME: Record<string, string> = { 'box-heavy': 'acme-web-6', 'box-tests': 'acme-web-7' }
export function agentsSummary(thread_id: string): SandboxAgentsSummary {
  if (thread_id !== LEAD) return { thread_id, sandboxes: [], running: 0 }
  const ids = [...new Set(agents.flatMap((agent) => (agent.box ? [agent.box] : [])))]
  const sandboxes = ids.map((box_id) => {
    const inside = agents.filter((agent) => agent.box === box_id)
    return { box_id, service: inside[0]!.service, name: NAME[box_id] ?? 'acme-web-8', label: { 'box-heavy': 'heavy', 'box-tests': 'browser tests' }[box_id] ?? 'main', state: inside.every((agent) => agent.done) ? 'asleep' as const : 'awake' as const, agents: inside.map((agent) => agent.id), price_micros_per_hour: inside[0]!.service === 'boat' ? 36_000 : box_id === 'box-heavy' ? 136_000 : 34_000, currency: 'USD' }
  })
  const price = sandboxes.filter((one) => one.state === 'awake').reduce((sum, one) => sum + (one.price_micros_per_hour ?? 0), 0)
  return { thread_id, sandboxes, running: agents.filter((agent) => !agent.done).length, ...(KIND === 'unpriced' || !price ? {} : { price_micros_per_hour: price, currency: 'USD' }) }
}
export function stopAgents() {
  const stopped = agents.filter((agent) => !agent.done).map((agent) => agent.id)
  agents = agents.map((agent) => ({ ...agent, done: true, asks: false }))
  return { stopped }
}

export const leadThread = { id: LEAD, project_id: 'web', title: 'Rebuild the checkout', provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'supervised', status: CARD || ASKS.startsWith('env') ? 'awaiting-approval' : KIND === 'settled' ? 'idle' : 'running', cwd: '/fixture/acme-web', pinned: false, created_at: ago(40), updated_at: ago(1), last_seq: 8 } as unknown as Thread

const BODY = `## What changed

- The cart, the checkout and the receipt read prices from the new API.
- A percentage coupon no longer discounts the shipping fee.
- Apple Pay and Google Pay are offered where the browser has them.

## How it was checked

I ran the unit tests and the browser tests against a copy of the shop with 40 saved carts. All of them pass, and the totals match the old checkout to the cent, except for the three carts with a percentage coupon, which were wrong before.

## Still open

The old cart endpoint is not removed. Two reports still read it, and they belong to another team.`
const request = (id: string, thread_id: string, minutes: number, tool_name: string, summary: string, input: unknown) => ({ id, thread_id, turn_id: `${thread_id}-t`, tool_call_id: `call-${id}`, tool_name, summary, suggestions: [], created_at: ago(minutes), input })
const wallets = { questions: [{ question: 'Which wallets should the checkout offer first?', header: 'Wallets', multiSelect: false, options: [{ label: 'Apple Pay and Google Pay', description: 'Both, where the browser has them' }, { label: 'Apple Pay only' }, { label: 'Google Pay only' }] }] }
let requests = [
  ...(ASKS === 'approval' || ASKS === 'three' ? [request('ask-pay', 'agent-pay', 3, 'Bash', 'pnpm add @stripe/stripe-js', { command: 'pnpm add @stripe/stripe-js', description: 'Add the Stripe client for the wallet buttons' })] : []),
  ...(ASKS === 'question' ? [request('ask-pay', 'agent-pay', 3, 'AskUserQuestion', wallets.questions[0]!.question, wallets)] : []),
  ...(ASKS === 'three' ? [request('ask-e2e', 'agent-e2e', 2, 'AskUserQuestion', wallets.questions[0]!.question, { questions: [{ question: 'Should the browser tests run against staging or a local copy?', header: 'Tests', multiSelect: false, options: [{ label: 'A local copy', description: 'Seeded with the 40 saved carts' }, { label: 'Staging' }] }] }), request('ask-perf', 'agent-perf', 1, 'Bash', 'npx lighthouse http://localhost:3000/checkout', { command: 'npx lighthouse http://localhost:3000/checkout --output json' })] : []),
]
/** The agents' requests that still wait (`approvals.list`). */
export const agentRequests = () => requests
/** An answer: the request goes, and its agent works again. Returns the agent, or nothing for another request. */
export function answerAgentRequest(id: string): Thread | undefined {
  const asked = requests.find((item) => item.id === id)
  if (!asked) return undefined
  requests = requests.filter((item) => item.id !== id)
  agents = agents.map((agent) => (agent.id === asked.thread_id && !requests.some((item) => item.thread_id === agent.id) ? { ...agent, asks: false } : agent))
  return agentThreads().find((thread) => thread.id === asked.thread_id)
}

const ENV_FILES = ASKS === 'env-none' ? [{ path: '.env.production', size: 1204 }, { path: 'apps/web/.env.staging', size: 410 }] : [{ path: '.env', size: 812 }, { path: '.env.production', size: 1204 }, { path: 'apps/web/.env.local', size: 240 }, { path: 'apps/web/.env.staging', size: 410 }]

export const leadCards = (): unknown[] => {
  if (ASKS.startsWith('env')) return [request('card', LEAD, 1, 'kybern_sandbox_env_files', 'Copy env files to Boat?', { project_id: 'web', project_name: 'acme-web', service: 'boat', service_name: 'Boat', env_files: ENV_FILES.map((file) => ({ ...file, allowed: false })) })]
  const card = (tool_name: string, summary: string, input: unknown) => [{ id: 'card', thread_id: LEAD, turn_id: 'lead-t', tool_name, summary, suggestions: [], created_at: ago(1), input }]
  if (CARD === 'agents') return card('kybern_sandbox_agents', 'Let agents use sandboxes for acme-web?', { project_id: 'web', project_name: 'acme-web', service: 'boat', service_name: 'Boat', max_sandboxes: 5, max_cpus: 16 })
  if (CARD === 'pull') return card('kybern_pull_request_create', 'Open a pull request', { title: 'Move the checkout to the new cart API', body: BODY, branch: 'kybern/4f2a91c3-77aa-4c1d-9b2e-0123456789ab', base: 'main', draft: false })
  if (CARD === 'pull-short') return card('kybern_pull_request_create', 'Open a pull request', { title: 'Fix the total when a coupon and free shipping meet', body: 'A percentage coupon no longer discounts the shipping fee.', branch: 'fix/coupon-total', base: 'main', draft: true })
  if (CARD === 'phones') return card('kybern_phones_agents', 'Let agents use phones', {})
  if (CARD === 'phone-sandbox') return card('kybern_phone_sandbox', 'Start a sandbox with an Android phone', { phone: 'android', service: 'instabox', service_name: 'instabox', price_micros_per_hour: 34_000, currency: 'USD' })
  if (CARD === 'iphone-sandbox') return card('kybern_phone_sandbox', 'Start a sandbox with an iPhone', { phone: 'ios', service: 'instabox', service_name: 'instabox', price_micros_per_hour: 1_200_000, currency: 'USD' })
  if (CARD === 'phone-wake') return card('kybern_phone_sandbox', 'Let this chat use phones in sandboxes', { phone: 'android', service: 'instabox', service_name: 'instabox', existing: true, price_micros_per_hour: 34_000, currency: 'USD' })
  return []
}

const audit = all.at(-1)!
const result = { task_id: `task-${audit.id}`, thread_id: audit.id, title: audit.title, provider: audit.provider, model: 'Opus 5.6', role: 'research', status: 'completed', workspace: 'sandbox', branch: 'kybern/agent-audit', result: 'Seven files read the old cart. Five are in `apps/web`, two are reports that another team owns.', files_touched: ['docs/cart.md'], diffstat: { files: 1, additions: 38, deletions: 0 } }
const launch = (agent: Agent, n: number) => ({
  role: 'tool_call', turn_id: 'lead-t', seq: 4 + n / 10, at: ago(agent.minutes), origin: { kind: 'root' }, is_error: false, complete: true,
  call: { id: `call-${agent.id}`, name: 'kybern_agent_delegate', input: { title: agent.title, provider: agent.provider, workspace: 'sandbox' } },
  output: { task_id: `task-${agent.id}`, thread_id: agent.id, title: agent.title, provider: agent.provider, model: agent.model, workspace: 'sandbox', status: agent.done ? 'completed' : 'running' },
})
export const leadTalk = () => [
  { role: 'user', id: 'lead-u0', turn_id: 'lead-t0', seq: 1, at: ago(30), message: { parts: [{ type: 'text', text: 'Rebuild the checkout on the new cart API. Use sandboxes, so my laptop stays quiet.' }] } },
  { role: 'assistant', id: 'lead-a0', turn_id: 'lead-t0', seq: 2, at: ago(25), origin: { kind: 'root' }, text: 'I’ll first find out what still reads the old cart.', complete: true },
  { role: 'turn_summary', turn_id: 'lead-t0', seq: 2.5, at: ago(24), stop_reason: 'end_turn', usage: { input_tokens: 1200, output_tokens: 600, cache_read_tokens: 0, cache_write_tokens: 0 }, duration_ms: 60000, terminal_message_id: 'lead-a0' },
  { role: 'user', id: 'lead-u', turn_id: 'lead-t', seq: 3, at: ago(16), message: { parts: [{ type: 'agent_results', items: [result] }] } },
  { role: 'assistant', id: 'lead-a', turn_id: 'lead-t', seq: 3.5, at: ago(15), origin: { kind: 'root' }, text: 'Seven files are affected, so I’m splitting the work.', complete: true },
  ...agents.filter((agent) => !agent.done && !agent.parent).map(launch),
]
