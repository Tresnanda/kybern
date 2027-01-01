// What sandboxes cost, the monthly limit, and sandboxes that failed or vanished, for the sandboxes fixture. Made-up data only.
//
// `SANDBOX_COST=one|nothing|missing|fails` changes the month (one service, nothing yet, a part Kybern missed, no answer),
// `SANDBOX_TODAY=2` is the second day of the month and `SANDBOX_SINCE=24` a month whose first sandbox came late,
// `SANDBOX_LIMIT` sets the monthly limit in dollars, `SANDBOX_CARD=limit` asks at the limit (`SANDBOX_REFUSES` says no to a new
// one that is too low), and `SANDBOX_PROBLEM` is what stops the thread `failed`: a subject, `key` (instabox wants to be connected
// again, also in Settings), `agent` (it couldn't be installed), or `every`, where Try again walks through all of them.
// `SANDBOX_UNSAVED` has work only in the sandbox. `SANDBOX_DELETING=one|new|several` can't save the sandboxes it is to delete:
// one with a save before, one without, and shared ones, where more is unsaved by the time the person says yes.
// `SANDBOX_LEFT=off|other` has sandboxes left at Boat, disconnected or with another account. `SANDBOX_NOTICE=found|unsaved`
// says so in the thread.
import { SANDBOX_GITHUB_SUBJECT, SANDBOX_SETUP_SUBJECT, SANDBOX_SIGN_IN_SUBJECT } from '../../../../packages/kybern-client/src/problems.ts'
import { SANDBOX_SUBJECTS, type Problem, type SandboxBoxCost, type SandboxesCostResult, type SandboxLimitStatus, type SandboxSpend, type Settings, type Thread } from '../../../../packages/kybern-client/src/types.ts'

const KIND = process.env.SANDBOX_COST ?? ''
const PROBLEM = process.env.SANDBOX_PROBLEM
const LIMIT = Number(process.env.SANDBOX_LIMIT ?? 0) * 1_000_000
const now = Date.now()
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString()
const refusal = (problem: object) => Object.assign(new Error('refused'), { rpc: { code: -32010, message: 'refused', data: { problem } } })

export const monthlyLimit = LIMIT ? { micros: LIMIT, currency: 'USD', time_zone: 'Europe/Berlin' } : undefined

// ---- the month ----

const EARLY = Number(process.env.SANDBOX_TODAY ?? 0)
/** The first day that anything ran. */
const SINCE = Number(process.env.SANDBOX_SINCE ?? 1)
const TODAY = new Date()
if (EARLY) TODAY.setDate(EARLY)

const spend = (dollars: number, at_least = false): SandboxSpend => ({ amounts: dollars ? [{ currency: 'USD', micros: Math.round(dollars * 1_000_000) }] : [], at_least, running_seconds: Math.round(dollars * 90_000) })
const boxCost = (box_id: string, service: string, project_id: string, dollars: number, threads: string[], prepared = false): SandboxBoxCost => ({ box_id, service, project_id, prepared, threads, awake: false, cost: spend(dollars) })
const all = [
  boxCost('i1', 'instabox', 'web', 1.62, ['done']), boxCost('i2', 'instabox', 'web', 0.94, ['shared-1', 'shared-2']), boxCost('i3', 'instabox', 'web', 0.31, ['asleep-pay']), boxCost('old-1', 'instabox', 'web', 0.12, ['forgotten']), boxCost('old-2', 'instabox', 'web', 0.05, ['forgotten-too']),
  boxCost('b1', 'boat', 'web', 0.58, ['approve']), boxCost('b0', 'boat', 'web', 0.14, [], true), boxCost('b3', 'boat', 'api', 0.41, ['asleep']), boxCost('b4', 'boat', 'web', 0.004, ['asleep-web']),
]
if (process.env.SANDBOX_AGENTS) all.push(boxCost('box-heavy', 'boat', 'web', 3.1, []), boxCost('box-tests', 'instabox', 'web', 0.84, []), boxCost('box-notes', 'boat', 'web', 0.12, []))
const boxes = process.env.SANDBOX_ALONE ? [boxCost('box-heavy', 'instabox', 'web', 41.66, []), boxCost('b0', 'instabox', 'web', 0.44, [], true)] : KIND === 'nothing' || (process.env.SANDBOX_DEMO !== 'used' && KIND !== 'one') ? [] : KIND === 'one' ? all.filter((box) => box.service === 'boat') : all
const dollars = (list: SandboxBoxCost[]) => list.reduce((sum, box) => sum + (box.cost.amounts[0]?.micros ?? 0), 0) / 1_000_000

/** What a sandbox cost this month (`sandboxes.list`). */
export const costOfBox = (box_id: string): SandboxSpend => boxes.find((box) => box.box_id === box_id)?.cost ?? spend(0)
/** The month so far, some days without any. */
function days(total: number) {
  const today = TODAY
  const weight = (day: number) => (day < SINCE ? 0 : EARLY ? day + 1 : [0, 6].includes(new Date(today.getFullYear(), today.getMonth(), day).getDay()) ? 0 : 2 + ((day * 7) % 9))
  const all = Array.from({ length: today.getDate() }, (_, i) => i + 1)
  const sum = all.reduce((n, day) => n + weight(day), 0)
  return all.filter((day) => weight(day)).map((day) => ({ date: `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`, cost: spend((total * weight(day)) / sum) }))
}
function status(limit: NonNullable<typeof monthlyLimit>, spent: number): SandboxLimitStatus {
  const left = Math.max(0, limit.micros - spent)
  return { limit, spent_micros: spent, held_micros: 0, left_micros: left, at_least: KIND === 'missing', reached: left === 0, month_start: ago(27 * 1440), month_end: ago(-4 * 1440) }
}
function cost(limit: typeof monthlyLimit | null): SandboxesCostResult {
  if (KIND === 'fails') throw refusal({ kind: 'internal', detail: 'database is locked' })
  const by = <K extends 'service' | 'project_id'>(key: K) => [...new Set(boxes.map((box) => box[key]))].map((id) => ({ id, cost: spend(dollars(boxes.filter((box) => box[key] === id))) })).sort((a, b) => (b.cost.amounts[0]?.micros ?? 0) - (a.cost.amounts[0]?.micros ?? 0))
  return {
    estimate: true, since: ago(27 * 1440), until: TODAY.toISOString(), total: spend(dollars(boxes), KIND === 'missing'),
    services: by('service').map(({ id, cost }) => ({ service: id, service_name: id === 'boat' ? 'Boat' : 'instabox', cost })),
    projects: by('project_id').map(({ id, cost }) => ({ project_id: id, project_name: id === 'web' ? 'acme-web' : 'acme-api', cost })),
    sandboxes: [...boxes].sort((a, b) => (b.cost.amounts[0]?.micros ?? 0) - (a.cost.amounts[0]?.micros ?? 0)),
    ...(boxes.length ? { days: days(dollars(boxes)) } : { days: [] }),
    ...(limit ? { limit: status(limit, dollars(boxes) * 1_000_000) } : {}),
  }
}

export const limitCard = (thread_id: string) => ({
  id: 'card', thread_id, turn_id: '00000000-0000-0000-0000-000000000000', tool_name: 'kybern_sandbox_limit', summary: 'Create another Boat sandbox? This month\'s limit of $20.00 is reached.', created_at: ago(1), suggestions: [],
  input: { project_id: 'web', box_id: 'b9', service: 'boat', service_name: 'Boat', status: status({ micros: 20_000_000, currency: 'USD', time_zone: 'Europe/Berlin' }, 20_310_000), price_micros_per_hour: 36_000, currency: 'USD' },
})
export function answerLimit(decision: { response?: { limit_micros?: number } }) {
  if (process.env.SANDBOX_REFUSES && decision.response?.limit_micros) throw refusal({ kind: 'invalid_input', subject: SANDBOX_SUBJECTS.monthlyLimit, title: 'This limit is too low now', hint: 'Sandboxes cost about $26.40 this month. Allow this one, or set a higher limit in Kybern\'s settings.', detail: 'the new limit is not above what this month\'s sandboxes cost' })
}

// ---- what stopped a sandbox ----

const retry = { id: 'sandbox_retry', label: 'Try again' }
const here = { id: 'sandbox_run_here', label: 'Run on this computer' }
/** As the daemon words them (`sandbox/service.rs`, `recover.rs`). */
export const KEY_REFUSED: Problem = { kind: 'signed_out', subject: SANDBOX_SUBJECTS.keyRefused, title: 'instabox no longer accepts Kybern\'s connection', hint: 'Approve Kybern there again.', detail: 'instabox answered 401 unauthorized', action: { id: 'sandbox_settings', label: 'Connect again', params: { service: 'instabox' } }, secondary: retry } as Problem
const every: Problem[] = [...Object.values(SANDBOX_SUBJECTS), SANDBOX_SIGN_IN_SUBJECT, SANDBOX_GITHUB_SUBJECT, SANDBOX_SETUP_SUBJECT, 'sandbox_of_tomorrow']
  // Without words of the daemon's own: what an older or a newer one may send.
  .map((subject) => ({ kind: /key|signed/.test(subject) ? 'signed_out' : 'offline', subject, detail: 'HTTP 418' }) as Problem)
let at = 0
export const subjectsShown = every.length
export const failedProblem = (usual: object): object => (PROBLEM === 'key' ? KEY_REFUSED : PROBLEM === 'every' ? every[at]! : PROBLEM === 'gone'
  ? { kind: 'not_found', subject: SANDBOX_SUBJECTS.boxGone, title: 'This sandbox no longer exists at Boat', hint: 'What the agent did after 28 December at 14:03 is lost. Everything before that is saved.', detail: 'Boat doesn\'t have the sandbox any more, and Kybern didn\'t delete it', action: retry, secondary: here }
  : PROBLEM === 'agent' ? { kind: 'internal', subject: SANDBOX_SUBJECTS.agentNotInstalled, title: 'Pi couldn\'t be installed in this sandbox', hint: 'If it keeps failing, start a thread with another agent.', detail: 'Pi\'s installer failed\n\nnpm error code ETARGET\nnpm error notarget No matching version found for @pi/cli@0.61.2.\nnpm error A complete log of this run can be found in: /home/sandbox/.npm/_logs/install.log' }
  : PROBLEM === 'paused' ? { kind: 'permission', subject: SANDBOX_SUBJECTS.planLimit, title: 'instabox paused this sandbox', hint: 'Your plan doesn\'t allow it to run, so delete a sandbox you don\'t need or change your plan at instabox.', detail: 'instabox paused the sandbox by itself (downgrade).', action: retry, secondary: here }
  : PROBLEM ? { kind: 'internal', subject: PROBLEM, detail: 'HTTP 418' } : usual)

const gone = new Date(new Date().getFullYear(), 11, 28, 14, 3).toISOString()
const usage = (key: string, n: number) => ({ key, turns: n, usage: { input_tokens: n * 2400, output_tokens: n * 1200, cache_read_tokens: n * 8000, cache_write_tokens: n * 300 }, cost_usd: n * 0.52 })
/** Something for the Usage page, which is about another bill. */
const usageSummary = (by: string) => ({ rows: by === 'day' ? Array.from({ length: 30 }, (_, i) => usage(new Date(now - (29 - i) * 86_400_000).toISOString().slice(0, 10), 5 + (i * 17) % 50)) : [usage('claude-code', 420), usage('codex', 260)], total: usage('total', 680) })

/** The answers to the calls of this part. `change` tells the app that a thread is different now. */
export const costHandlers = (p: Record<string, any>, settings: () => Partial<Settings>, thread: (id: string) => Thread | undefined, change: (thread: Thread) => void): Record<string, () => unknown> => ({
  'sandboxes.cost': () => cost(settings().sandboxes?.monthly_limit as typeof monthlyLimit),
  'usage.summary': () => usageSummary(p.group_by),
  'sandbox.retry': () => {
    const item = thread(p.thread_id)!
    if (PROBLEM === 'every') { at = (at + 1) % every.length; item.sandbox!.problem = every[at]! } else item.sandbox = { ...item.sandbox!, stage: 'starting', state: 'starting', problem: undefined }
    change(item)
    return item
  },
  'sandbox.run_here': () => {
    if (process.env.SANDBOX_UNSAVED && !p.leave_unsaved) throw refusal({ kind: 'conflict', subject: SANDBOX_SUBJECTS.unsaved, title: 'Some work is only in this sandbox', hint: 'What the agent did after 28 December at 14:03 isn\'t saved, and would be deleted with the sandbox.', detail: 'the sandbox has work that isn\'t saved here', action: retry, secondary: { id: 'sandbox_run_here', label: 'Go on without it', params: { leave_unsaved: true } } })
    const item = thread(p.thread_id)!
    item.sandbox = undefined
    change(item)
    return { thread: item, work_left_behind: !!p.leave_unsaved }
  },
})
/** `sandbox.get` for a thread whose sandbox vanished. */
export const lostWith = (thread_id: string) => (thread_id === 'lost' ? { lost: { found_at: ago(5), work_lost: true, since: gone } } : {})

// ---- deleting ----

const DELETING = process.env.SANDBOX_DELETING
const saved = (minutes: number) => new Date(Date.parse(gone) + minutes * 60_000).toISOString()
let refused = false
/** `sandbox.get` for a sandbox whose deletion waits for work that can't be saved. */
export const unsavedWith = (thread_id: string) => {
  if (!DELETING) return {}
  const unsaved_work = DELETING === 'several' ? [{ thread_id: 'shared-1', saved_at: saved(0) }, ...(refused ? [{ thread_id: 'shared-2' }] : [])] : [{ thread_id, ...(DELETING === 'new' ? {} : { saved_at: saved(0) }) }]
  return { deleting: true, unsaved_work, unsaved: unsaved_work.map((work) => work.thread_id) }
}
export function deleteBox(p: Record<string, any>) {
  if (DELETING !== 'several' || refused) return {}
  refused = true
  throw refusal({ kind: 'conflict', subject: SANDBOX_SUBJECTS.boxUnavailable, title: 'More work would be lost than was shown', hint: 'Look at what isn\'t saved yet, then decide again.', detail: `other work would be lost than what was named: ${p.without_saving?.length}` })
}
/** `projects.remove` while its threads have sandboxes (`orchestrator/sandbox.rs`). */
export function projectHasBoxes(threads: readonly Thread[]) {
  const own = threads.filter((item, i) => item.sandbox?.box_id && threads.findIndex((other) => other.sandbox?.box_id === item.sandbox!.box_id) === i)
  if (!own.length) return {}
  const one = own.length === 1
  throw refusal({ kind: 'conflict', subject: SANDBOX_SUBJECTS.projectHasBoxes, title: one ? 'This project still has a sandbox' : `This project still has ${own.length} sandboxes`, hint: one ? `Delete the sandbox of “${own[0]!.title}” first.` : 'Delete them first.', detail: `the project has ${own.length} sandboxes`, action: { id: 'sandbox_delete', label: one ? 'Delete sandbox…' : 'Show sandboxes', params: { threads: own.map((item) => item.id) } } })
}

/** Sandboxes left where Kybern can't reach them (`sandbox/left.rs`). */
export const leftAt: Problem = { kind: 'signed_out', subject: SANDBOX_SUBJECTS.notConnected, title: '2 sandboxes are still at Boat', hint: 'They can cost money. Connect Boat with sam@acme.example to use or delete them.', detail: 'sandboxes are left at Boat' }

const GONE = 'This sandbox no longer exists at Boat. What the agent did after 28 December at 14:03 is lost. Everything before that is saved.'
const NOTICES: Record<string, string> = {
  found: 'The sandbox that seemed lost still exists at Boat as “acme-api-0”, with work that isn\'t saved. Kybern won\'t use or delete it, and it can cost money. Get what you need from it there, then delete it there.',
  unsaved: 'This sandbox isn\'t deleted yet, because its work can\'t be saved. Kybern keeps trying. To delete it without saving, delete it again.',
}
/** What the daemon wrote into a thread about its sandbox. */
export const noticesOf = (id: string) => {
  const text = id === 'lost' ? GONE : id === 'asleep' ? NOTICES[process.env.SANDBOX_NOTICE ?? ''] : undefined
  return text ? [{ role: 'notice', turn_id: `${id}-t`, seq: 7, at: ago(5), level: 'warning', text, data: { kind: 'sandbox', ...lostWith(id) }, ...(id === 'lost' ? { problem: { kind: 'not_found', subject: SANDBOX_SUBJECTS.boxGone, detail: 'gone' } } : {}) }] : []
}
