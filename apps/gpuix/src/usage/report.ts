// The Usage page's view model: what the page shows, in plain numbers, and the wording rules for them. The page
// (`UsageReport.tsx`) renders only this; whoever loads usage fills it in. Nothing here reads the wire.
import type { ProviderKind, UsageGroup } from '../../../../packages/kybern-client/src/types.ts'

export type UsagePeriod = '7' | '30' | 'all'

/** Token counts, all in tokens. Input includes the prompt cache; output includes reasoning. */
export interface TokenCounts {
  /** Every input token the model processed: uncached input, cache reads and cache writes. */
  input: number
  /** The part of `input` read from the prompt cache. */
  cacheRead: number
  /** The part of `input` written to the prompt cache. */
  cacheWrite: number
  /** Every output token, reasoning included. */
  output: number
  /** The part of `output` spent on reasoning; null when the agent doesn't report it. */
  reasoning: number | null
}

/**
 * Dollar figures, all in US dollars at API list prices: what the turns would cost pay-as-you-go, never the
 * subscription bill. The estimate is `modelPriced + providerReported`.
 */
export interface CostEstimate {
  /** `model_priced`: tokens times the model's list price from Kybern's price table. */
  modelPriced: number
  /** `provider_reported`: the cost the agent reported itself (OpenCode, Pi and Grok Build do). */
  providerReported: number
  /** The agents whose own figures make up `providerReported`, for the note. */
  reportedBy: ProviderKind[]
  /** Turns that have no price (a model missing from the table and no reported cost). Their tokens count; no dollars are added. */
  unpricedTurns: number
  /** Dollars the cache reads saved against the same tokens at the full input price; null when no priced turn read the cache. */
  cacheSavings: number | null
}

export interface UsageFigures {
  /** Turns recorded, failed ones included. */
  turns: number
  /** Turns whose counts are incomplete: failed turns, and turns recorded before per-turn token records. They are in every total. */
  partialTurns: number
  tokens: TokenCounts
  cost: CostEstimate
}

/** One line of the breakdown. */
export interface UsageRowView {
  /** Stable key: the agent kind, the model id, a `YYYY-MM-DD` day or a thread id. */
  key: string
  /** What the row is called: the agent, the model actually used (`claude-opus-4-5`), the day or the thread's title. */
  label: string
  /** The agent, for its mark: agent and model rows, and the agent a thread ran on. */
  provider?: ProviderKind
  /** The row's own usage. A thread's is the thread alone, without its subagents. */
  own: UsageFigures
  /** Thread rows with subagents only: the thread and every subagent together, and how many subagents there are. */
  withSubagents?: { subagents: number; figures: UsageFigures }
}

/** One UTC day of the chart. */
export interface UsageDay {
  /** `YYYY-MM-DD`, UTC. */
  day: string
  /** Processed tokens that day (input with cache, plus output). */
  tokens: number
}

export interface UsageReportView {
  period: UsagePeriod
  group: UsageGroup
  /** The whole period: every thread and subagent. */
  total: UsageFigures
  /** The period's first and last day, `YYYY-MM-DD` UTC. For All time, `start` is the day of the first recorded turn. */
  start: string
  end: string
  /** Processed tokens per day between `start` and `end`; days without turns may be left out. */
  days: UsageDay[]
  rows: UsageRowView[]
  /** Every agent with a turn in the period and its usage, whatever the grouping: the subscription value prices each agent against its own plan. */
  agents: UsageAgentView[]
  /** Recorded turns the daemon couldn't read, left out of every figure: above 0 the totals may be low. */
  unreadableTurns: number
}

/** One agent's usage over the period. */
export interface UsageAgentView {
  provider: ProviderKind
  figures: UsageFigures
}

// ---- numbers ----

/** Every token the model handled: input (cache included) and output (reasoning included). */
export const processed = (t: TokenCounts) => t.input + t.output
/** Input that wasn't read from the cache (cache writes are new input, so they count here). */
export const uncachedInput = (t: TokenCounts) => Math.max(0, t.input - t.cacheRead)
/** The estimate in dollars: priced from the table plus reported by the agents. */
export const estimate = (c: CostEstimate) => c.modelPriced + c.providerReported
/** Turns with a price. */
export const pricedTurns = (f: UsageFigures) => Math.max(0, f.turns - f.cost.unpricedTurns)

/** "950", "9.4k", "184k", "3.2M", "1.84B". */
export function tokenCount(n: number): string {
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
  if (n < 1_000_000_000) return `${(n / 1_000_000).toFixed(n < 100_000_000 ? 1 : 0)}M`
  return `${(n / 1_000_000_000).toFixed(2)}B`
}

/** "$0.42", "$1,284.10", "$12,840" (no cents from $10,000), "<$0.01" for a priced amount under a cent. */
export function dollars(n: number): string {
  if (n > 0 && n < 0.01) return '<$0.01'
  const cents = n < 10_000
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: cents ? 2 : 0 })}`
}

export interface CostText {
  /** The figure, or "Not priced" when the row has no priced dollars at all: never "$0.00" or "<$0.01" for those. */
  text: string
  /** True for "Not priced": drawn in secondary ink. */
  missing: boolean
  /** "3 turns not priced" when some turns of a priced row have no price, else null. */
  unpriced: string | null
}

/**
 * How a row's or a total's cost reads. A turn counts as not priced when any part of it has no price (a subagent's
 * model, say), so a row whose turns are all "not priced" can still carry dollars: it shows them, with the count.
 */
export function costText(f: UsageFigures): CostText {
  const unpriced = f.cost.unpricedTurns
  if (f.turns > 0 && pricedTurns(f) === 0 && estimate(f.cost) === 0) return { text: 'Not priced', missing: true, unpriced: null }
  return { text: dollars(estimate(f.cost)), missing: false, unpriced: unpriced > 0 ? `${turnCount(unpriced)} not priced` : null }
}

export const turnCount = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'turn' : 'turns'}`

/** The tip on a partial mark, "3 partial turns: counts may be low"; null without partial turns. */
export function partialText(f: UsageFigures): string | null {
  if (f.partialTurns <= 0) return null
  return `${f.partialTurns.toLocaleString('en-US')} partial ${f.partialTurns === 1 ? 'turn' : 'turns'}: counts may be low`
}

/** "2 turns couldn’t be read, so the totals may be low."; null when every turn was read. */
export function unreadableText(n: number): string | null {
  if (n <= 0) return null
  return `${turnCount(n)} couldn’t be read, so the totals may be low. Update Kybern to include ${n === 1 ? 'it' : 'them'}.`
}

/**
 * The Model breakdown counts a turn once for each model it used, so its turns can add up to more than the total.
 * The sentence that says so, only when they do.
 */
export function modelTurnsText(view: Pick<UsageReportView, 'group' | 'rows' | 'total'>): string | null {
  if (view.group !== 'model') return null
  const sum = view.rows.reduce((n, r) => n + r.own.turns, 0)
  return sum > view.total.turns ? 'A turn that used more than one model counts once for each.' : null
}

/** The note under the breakdown, one sentence: who reported their own cost, and what input counts. */
export function noteText(c: CostEstimate, names: Record<string, string>): string {
  const reporters = c.providerReported > 0 ? c.reportedBy.map(kind => names[kind] ?? kind) : []
  if (!reporters.length) return 'Input includes cache reads and writes.'
  const who = reporters.length > 1 ? `${reporters.slice(0, -1).join(', ')} and ${reporters.at(-1)}` : reporters[0]!
  return `${who} reported ${reporters.length > 1 ? 'their' : 'its'} own cost; input includes cache reads and writes.`
}

// ---- subscription value ----

/** Days in the period, counting both ends; All time runs from the first recorded turn. */
export function periodDays(view: Pick<UsageReportView, 'period' | 'start' | 'end'>): number {
  if (view.period !== 'all') return Number(view.period)
  const span = (Date.parse(`${view.end}T00:00:00Z`) - Date.parse(`${view.start}T00:00:00Z`)) / 86_400_000
  return Number.isFinite(span) ? Math.max(1, Math.round(span) + 1) : 1
}

/** A plan Kybern read from one of an agent's accounts ("Max (20x)", "Plus"). */
export interface KnownPlan {
  name: string
  /** Its monthly list price in US dollars, or null when Kybern doesn't know it (team and enterprise plans). */
  monthly: number | null
}

/** One agent's plan, as the subscription value counts it. */
export interface AgentPlan {
  provider: ProviderKind
  /** What the agent's plans cost a month, in US dollars; null when the agent has no plan to count. */
  monthly: number | null
  /** `account`: priced from the plans Kybern read from its accounts. `set`: the price the person entered. */
  source: 'account' | 'set' | null
  /** The plans Kybern read from its accounts, "Max (20x)" or "Max (20x) and Pro"; null when none. */
  name: string | null
}

/** Monthly list prices of the individual plans Kybern reads by name, in US dollars. */
const PLAN_PRICES: Partial<Record<ProviderKind, Record<string, number>>> = {
  'claude-code': { pro: 20, 'max (5x)': 100, 'max (20x)': 200 },
  codex: { plus: 20, pro: 200 },
  cursor: { pro: 20, 'pro+': 60, ultra: 200 },
}

/** The monthly list price of a plan Kybern read, by agent and plan name; null for a plan without a known price. */
export function knownPlan(provider: ProviderKind, name: string): KnownPlan {
  return { name, monthly: PLAN_PRICES[provider]?.[name.trim().toLowerCase()] ?? null }
}

/**
 * Each agent's plan: a price the person set wins, else the sum of the known prices of the plans read from its
 * accounts. Lists every agent in `agents` and every agent with a plan, in that order.
 */
export function agentPlans(agents: readonly ProviderKind[], known: Partial<Record<ProviderKind, readonly KnownPlan[]>>, set: Partial<Record<string, number>>): AgentPlan[] {
  const kinds = [...new Set([...agents, ...Object.keys(known) as ProviderKind[], ...Object.keys(set) as ProviderKind[]])]
  return kinds.map(provider => {
    const plans = known[provider] ?? []
    const name = plans.length ? [...new Set(plans.map(p => p.name))].join(' and ') : null
    const own = set[provider]
    if (own !== undefined && own > 0) return { provider, monthly: own, source: 'set', name }
    const priced = plans.filter(p => p.monthly !== null)
    return priced.length ? { provider, monthly: priced.reduce((n, p) => n + p.monthly!, 0), source: 'account', name } : { provider, monthly: null, source: null, name }
  })
}

/** What decides where the old single plan price goes, and when. */
export interface CarryFacts {
  /** The accounts list came back, and it has a signed-in (or not yet checked) Claude Code account. */
  claudeAccount: boolean
  /**
   * A live `usage.limits` read for Claude Code has come back in this daemon run (its plan read, or the read failed),
   * not values kept from an earlier run.
   */
  claudeRead: boolean
  /** The agents with a turn in all the recorded usage; null until that summary has loaded. */
  agentsWithTurns: readonly ProviderKind[] | null
}

/**
 * The agent that inherits the single plan price earlier versions kept for every agent, or null while Kybern can't
 * tell yet: with a Claude Code account, until a live read says whether its plan is known. The price goes to the one
 * agent the person has used, else to Claude Code.
 */
export function carryTarget(facts: CarryFacts): ProviderKind | null {
  if (facts.claudeAccount && !facts.claudeRead) return null
  if (!facts.agentsWithTurns) return null
  return facts.agentsWithTurns.length === 1 ? facts.agentsWithTurns[0]! : 'claude-code'
}

/** Whether a limits entry comes from a live read in this daemon run: values kept from the last run don't count. */
export function readLive(entry: { source?: string; stale?: string }): boolean {
  if (entry.stale) return entry.stale !== 'from_last_run'
  return entry.source === 'live'
}

/**
 * The plan prices set per agent after carrying the old single price over to `target`: unless Kybern read a priced plan
 * for it from its accounts or a price is set for it already, which is never overwritten. Null when nothing changes
 * (the old value is dropped either way).
 */
export function carryPlanCost(old: unknown, set: unknown, target: ProviderKind, targetPlans: readonly KnownPlan[] | undefined): Record<string, number> | null {
  const price = Number(old)
  if (!Number.isFinite(price) || price <= 0) return null
  const current = set && typeof set === 'object' && !Array.isArray(set) ? set as Record<string, unknown> : {}
  const own = current[target]
  if (typeof own === 'number' && own > 0) return null
  if (targetPlans?.some(plan => plan.monthly !== null)) return null
  const kept = Object.fromEntries(Object.entries(current).filter((e): e is [string, number] => typeof e[1] === 'number' && Number.isFinite(e[1]) && e[1] > 0))
  return { ...kept, [target]: price }
}

/**
 * The subscription value: the estimate of the agents that have a plan and a turn in the period against what those
 * plans cost over the same days (monthly × days / 30). A plan whose agent had no turn isn't counted, and agents
 * with turns but no plan are left out (`leftOut`). Null without such a plan or a priced turn of a planned agent.
 * `atLeast` when some of those turns have no price, so the true value is higher.
 */
export function planValue(view: UsageReportView, plans: readonly AgentPlan[]) {
  const used = new Set(view.agents.filter(a => a.figures.turns > 0).map(a => a.provider))
  const planned = plans.filter(p => p.monthly !== null && p.monthly > 0 && used.has(p.provider))
  const covered = view.agents.filter(a => planned.some(p => p.provider === a.provider))
  if (!planned.length || !covered.some(a => pricedTurns(a.figures) > 0)) return null
  const days = periodDays(view)
  const planCost = planned.reduce((n, p) => n + p.monthly!, 0) * days / 30
  const spent = covered.reduce((n, a) => n + estimate(a.figures.cost), 0)
  const leftOut = view.agents.filter(a => a.figures.turns > 0 && !covered.includes(a)).map(a => a.provider)
  return { multiple: spent / planCost, planCost, spent, days, atLeast: covered.some(a => a.figures.cost.unpricedTurns > 0), leftOut }
}

/** "4.2×", "31×", and "<0.1×" below a tenth, which would round to "0.0×". */
export const multipleText = (m: number) => m < 0.1 ? '<0.1×' : `${m >= 10 ? Math.round(m).toLocaleString('en-US') : m.toFixed(1)}×`

// ---- chart ----

export interface ChartBar {
  /** First day of the bar, `YYYY-MM-DD`. */
  key: string
  /** Processed tokens in the bar. */
  tokens: number
  /** The bar's span for its tip: "Dec 18", "Week of Dec 8", "Dec 2026". */
  label: string
}

const DAY = 86_400_000
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`)
const short = (ms: number, year = false) => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC', ...(year ? { year: 'numeric' } : {}) })
const month = (ms: number) => new Date(ms).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' })

/**
 * The chart's bars. 7 and 30 days show a bar a day. All time shows the whole history: a bar a day up to 30 days
 * (ending today, like the 30-day view), a bar a week up to 26 weeks, then a bar a month.
 */
export function chartBars(view: Pick<UsageReportView, 'period' | 'start' | 'end' | 'days'>): { bars: ChartBar[]; unit: 'day' | 'week' | 'month' } {
  const end = dayMs(view.end)
  const byDay = new Map<string, number>()
  for (const d of view.days) byDay.set(d.day, (byDay.get(d.day) ?? 0) + d.tokens)
  const span = view.period === 'all' ? periodDays(view) : Number(view.period)
  if (span <= 30) {
    const length = view.period === '7' ? 7 : 30
    const bars = Array.from({ length }, (_, i) => {
      const ms = end - (length - 1 - i) * DAY
      return { key: isoDay(ms), tokens: byDay.get(isoDay(ms)) ?? 0, label: short(ms) }
    })
    return { bars, unit: 'day' }
  }
  const start = dayMs(view.start)
  if (span <= 26 * 7) {
    // Weeks end on the last day, so the newest bar is always a full week up to today.
    const weeks = Math.ceil(span / 7)
    const bars = Array.from({ length: weeks }, (_, i) => {
      const from = end - ((weeks - i) * 7 - 1) * DAY
      let tokens = 0
      for (let d = 0; d < 7; d++) tokens += byDay.get(isoDay(from + d * DAY)) ?? 0
      return { key: isoDay(from), tokens, label: `Week of ${short(Math.max(from, start))}` }
    })
    return { bars, unit: 'week' }
  }
  const first = new Date(start)
  const last = new Date(end)
  const months = (last.getUTCFullYear() - first.getUTCFullYear()) * 12 + last.getUTCMonth() - first.getUTCMonth() + 1
  const totals = new Map<string, number>()
  for (const [day, tokens] of byDay) totals.set(day.slice(0, 7), (totals.get(day.slice(0, 7)) ?? 0) + tokens)
  const bars = Array.from({ length: months }, (_, i) => {
    const ms = Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + i, 1)
    const key = isoDay(ms)
    return { key, tokens: totals.get(key.slice(0, 7)) ?? 0, label: month(ms) }
  })
  return { bars, unit: 'month' }
}

/** The three axis labels under the chart: first, middle and last bar. */
export function axisLabels(bars: readonly ChartBar[], unit: 'day' | 'week' | 'month'): string[] {
  if (!bars.length) return []
  const picks = [bars[0]!, bars[Math.floor(bars.length / 2)]!, bars.at(-1)!]
  return picks.map(bar => unit === 'month' ? month(dayMs(bar.key)) : short(dayMs(bar.key)))
}

/** The empty figures, for a period without turns. */
export const NO_USAGE: UsageFigures = {
  turns: 0,
  partialTurns: 0,
  tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: null },
  cost: { modelPriced: 0, providerReported: 0, reportedBy: [], unpricedTurns: 0, cacheSavings: null },
}
