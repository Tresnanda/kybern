// Realistic Usage page and context meter data for the gallery (`KIT_SECTION=usage`, `usage-context`) and tests.
// Numbers follow real months: Claude Code reads most input from the cache, Codex a little less, and cache writes
// are a few percent of input.
import type { ProviderKind, UsageGroup } from '../../../../packages/kybern-client/src/types.ts'
import type { ContextView } from './context.ts'
import { knownPlan, NO_USAGE, type KnownPlan, type UsageAgentView, type UsageDay, type UsageFigures, type UsagePeriod, type UsageReportView, type UsageRowView } from './report.ts'

const M = 1_000_000

interface Spec { turns: number; input: number; cached: number; written?: number; output: number; reasoning?: number | null; priced?: number; reported?: number; reportedBy?: ProviderKind[]; unpriced?: number; partial?: number; savings?: number | null }

/** One row's figures from millions of tokens and dollars. */
export function figures(s: Spec): UsageFigures {
  return {
    turns: s.turns,
    partialTurns: s.partial ?? 0,
    tokens: { input: s.input * M, cacheRead: s.cached * M, cacheWrite: (s.written ?? 0) * M, output: s.output * M, reasoning: s.reasoning === undefined ? null : s.reasoning === null ? null : s.reasoning * M },
    cost: { modelPriced: s.priced ?? 0, providerReported: s.reported ?? 0, reportedBy: s.reportedBy ?? [], unpricedTurns: s.unpriced ?? 0, cacheSavings: s.savings ?? null },
  }
}

/** Figures added up, as the daemon totals rows. */
export function sum(list: readonly UsageFigures[]): UsageFigures {
  return list.reduce<UsageFigures>((a, b) => ({
    turns: a.turns + b.turns,
    partialTurns: a.partialTurns + b.partialTurns,
    tokens: {
      input: a.tokens.input + b.tokens.input,
      cacheRead: a.tokens.cacheRead + b.tokens.cacheRead,
      cacheWrite: a.tokens.cacheWrite + b.tokens.cacheWrite,
      output: a.tokens.output + b.tokens.output,
      reasoning: a.tokens.reasoning === null && b.tokens.reasoning === null ? null : (a.tokens.reasoning ?? 0) + (b.tokens.reasoning ?? 0),
    },
    cost: {
      modelPriced: a.cost.modelPriced + b.cost.modelPriced,
      providerReported: a.cost.providerReported + b.cost.providerReported,
      reportedBy: [...new Set([...a.cost.reportedBy, ...b.cost.reportedBy])],
      unpricedTurns: a.cost.unpricedTurns + b.cost.unpricedTurns,
      cacheSavings: a.cost.cacheSavings === null && b.cost.cacheSavings === null ? null : (a.cost.cacheSavings ?? 0) + (b.cost.cacheSavings ?? 0),
    },
  }), NO_USAGE)
}

/** A day series ending on `end`, weekdays busier than weekends, scaled so it adds up to `total` tokens. */
function series(end: string, length: number, total: number, seed: number, quietFrom = 0): UsageDay[] {
  let x = seed
  const rand = () => { x = (x * 16807) % 2147483647; return x / 2147483647 }
  const last = Date.parse(`${end}T00:00:00Z`)
  const raw = Array.from({ length }, (_, i) => {
    const ms = last - (length - 1 - i) * 86_400_000
    const weekend = [0, 6].includes(new Date(ms).getUTCDay())
    const ramp = 0.55 + 0.45 * i / length
    return { day: new Date(ms).toISOString().slice(0, 10), weight: i < quietFrom ? 0 : (weekend ? 0.25 : 1) * ramp * (0.35 + rand()) }
  })
  const weights = raw.reduce((n, d) => n + d.weight, 0) || 1
  return raw.filter(d => d.weight > 0).map(d => ({ day: d.day, tokens: Math.round(d.weight / weights * total) }))
}

const END = '2026-12-19'
const total = (f: UsageFigures) => f.tokens.input + f.tokens.output
const row = (key: string, label: string, own: UsageFigures, provider?: ProviderKind, withSubagents?: UsageRowView['withSubagents']): UsageRowView => ({ key, label, own, ...(provider ? { provider } : {}), ...(withSubagents ? { withSubagents } : {}) })

/** By agent, the agents are the rows; any other grouping names them (`agents`). */
function report(period: UsagePeriod, group: UsageGroup, rows: UsageRowView[], start: string, seed: number, totalFigures?: UsageFigures, agents?: UsageAgentView[]): UsageReportView {
  const all = totalFigures ?? sum(rows.map(r => r.withSubagents?.figures ?? r.own))
  const length = Math.round((Date.parse(`${END}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000) + 1
  // By day, the chart is the rows themselves.
  const days = group === 'day' ? rows.map(r => ({ day: r.key, tokens: total(r.own) })) : series(END, length, total(all), seed)
  return { period, group, total: all, start, end: END, days, rows, agents: agents ?? rows.map(r => ({ provider: r.provider!, figures: r.own })) }
}

// ---- a normal month: Claude Code and Codex, everything priced ----

const claude = figures({ turns: 412, input: 186.4, cached: 171.2, written: 9.6, output: 2.14, reasoning: 0.41, priced: 284.12, savings: 461.7 })
const codex = figures({ turns: 168, input: 52.3, cached: 44.1, output: 0.92, reasoning: 0.38, priced: 63.4, savings: 49.62 })
export const normal = report('30', 'provider', [row('claude-code', 'Claude Code', claude, 'claude-code'), row('codex', 'Codex', codex, 'codex')], '2026-11-20', 7)

// ---- a large month, by model ----

const opus = figures({ turns: 3120, input: 2210, cached: 2068, written: 96.4, output: 21.8, reasoning: 4.2, priced: 4102.55, savings: 9306 })
const sonnet = figures({ turns: 1288, input: 512, cached: 471, written: 30.2, output: 6.9, reasoning: 1.1, priced: 498.3, savings: 1271.7 })
const gpt = figures({ turns: 940, input: 388, cached: 341, output: 4.6, reasoning: 2.2, priced: 211.86, savings: 383.6 })
const haiku = figures({ turns: 602, input: 41.2, cached: 33.9, written: 2.4, output: 1.3, priced: 9.74, savings: 3.05 })
export const largeMonth = report('30', 'model', [
  row('claude-opus-4-5', 'claude-opus-4-5', opus, 'claude-code'),
  row('claude-sonnet-4-5', 'claude-sonnet-4-5', sonnet, 'claude-code'),
  row('gpt-5.1-codex', 'gpt-5.1-codex', gpt, 'codex'),
  row('claude-haiku-4-5', 'claude-haiku-4-5', haiku, 'claude-code'),
], '2026-11-20', 11, undefined, [{ provider: 'claude-code', figures: sum([opus, sonnet, haiku]) }, { provider: 'codex', figures: gpt }])

// ---- mixed sources: priced, reported by the agent, and unpriced ----

const claudeMixed = figures({ turns: 96, input: 38.2, cached: 34.9, written: 2.1, output: 0.48, priced: 61.27, savings: 94.2 })
const opencode = figures({ turns: 54, input: 12.6, cached: 10.1, output: 0.31, reported: 18.2, reportedBy: ['opencode'] })
const pi = figures({ turns: 21, input: 3.4, cached: 2.6, output: 0.09, reported: 4.06, reportedBy: ['pi'] })
const cursor = figures({ turns: 37, input: 9.8, cached: 0, output: 0.22, unpriced: 37 })
const antigravity = figures({ turns: 12, input: 2.1, cached: 1.2, output: 0.05, priced: 2.18, unpriced: 4 })
export const mixed = report('7', 'provider', [
  row('claude-code', 'Claude Code', claudeMixed, 'claude-code'),
  row('opencode', 'OpenCode', opencode, 'opencode'),
  row('cursor', 'Cursor', cursor, 'cursor'),
  row('pi', 'pi', pi, 'pi'),
  row('antigravity', 'Antigravity', antigravity, 'antigravity'),
], '2026-12-13', 3)

// ---- partial rows: failed turns and turns from before the token records, by day ----

const days: [string, UsageFigures][] = [
  ['2026-12-19', figures({ turns: 31, input: 14.2, cached: 12.9, written: 0.7, output: 0.18, priced: 22.4, savings: 35.1, partial: 2 })],
  ['2026-12-18', figures({ turns: 44, input: 19.8, cached: 18.1, written: 1.0, output: 0.26, priced: 30.91, savings: 49.4 })],
  ['2026-12-17', figures({ turns: 12, input: 4.6, cached: 3.1, written: 0.4, output: 0.07, priced: 8.02, savings: 7.8, partial: 1 })],
  ['2026-12-16', figures({ turns: 27, input: 11.3, cached: 0, output: 0.12, priced: 41.66, partial: 27 })],
  ['2026-12-15', figures({ turns: 19, input: 7.7, cached: 0, output: 0.09, priced: 28.3, partial: 19 })],
]
export const partial = report('7', 'day', days.map(([day, f]) => row(day, day, f)), '2026-12-13', 5, undefined, [{ provider: 'claude-code', figures: sum(days.map(([, f]) => f)) }])

// ---- threads with subagents ----

const lead = figures({ turns: 18, input: 9.4, cached: 8.7, written: 0.5, output: 0.14, priced: 14.82, savings: 23.9 })
const leadAll = sum([lead, figures({ turns: 41, input: 27.1, cached: 24.2, written: 1.6, output: 0.52, priced: 47.36, savings: 66.2 })])
const fix = figures({ turns: 9, input: 6.1, cached: 5.6, written: 0.3, output: 0.08, priced: 8.9, savings: 15.3 })
const fixAll = sum([fix, figures({ turns: 6, input: 3.9, cached: 3.1, written: 0.4, output: 0.05, priced: 6.61, savings: 8.4 })])
const review = figures({ turns: 7, input: 4.2, cached: 3.7, output: 0.05, priced: 3.12, savings: 4.1 })
const docs = figures({ turns: 3, input: 0.9, cached: 0.6, output: 0.02, reported: 0.38, reportedBy: ['opencode'] })
export const subagents = report('30', 'thread', [
  row('t1', 'Kybern cost and token accuracy audit', lead, 'claude-code', { subagents: 4, figures: leadAll }),
  row('t2', 'Fix the relay token check', fix, 'claude-code', { subagents: 1, figures: fixAll }),
  row('t3', 'Review the Windows installer changes', review, 'codex'),
  row('t4', 'Tidy the release notes', docs, 'opencode'),
], '2026-11-20', 13, sum([leadAll, fixAll, review, docs]), [{ provider: 'claude-code', figures: sum([leadAll, fixAll]) }, { provider: 'codex', figures: review }, { provider: 'opencode', figures: docs }])

// ---- all time: since June, by month ----

export const allTime = report('all', 'provider', [
  row('claude-code', 'Claude Code', figures({ turns: 6210, input: 3180, cached: 2960, written: 140, output: 34.2, reasoning: 7.1, priced: 5644.1, savings: 12840 }), 'claude-code'),
  row('codex', 'Codex', figures({ turns: 1870, input: 702, cached: 611, output: 8.8, reasoning: 3.9, priced: 412.38, savings: 690.2, partial: 212 }), 'codex'),
  row('opencode', 'OpenCode', figures({ turns: 140, input: 31, cached: 24, output: 0.7, reported: 41.2, reportedBy: ['opencode'] }), 'opencode'),
  row('cursor', 'Cursor', figures({ turns: 88, input: 21, cached: 0, output: 0.4, unpriced: 88 }), 'cursor'),
], '2026-06-03', 17)

export const empty: UsageReportView = { period: '7', group: 'provider', total: NO_USAGE, start: '2026-12-13', end: END, days: [], rows: [], agents: [] }

export const REPORTS: Record<string, UsageReportView> = { normal, 'large-month': largeMonth, mixed, partial, subagents, 'all-time': allTime, empty }

// ---- plans Kybern read from each agent's accounts ----

/** The plans each fixture's accounts report; `partial` and `subagents` have none, so they ask for a price. */
export const KNOWN_PLANS: Record<string, Partial<Record<ProviderKind, KnownPlan[]>>> = {
  normal: { 'claude-code': [knownPlan('claude-code', 'Max (20x)')], codex: [knownPlan('codex', 'Plus')] },
  'large-month': { 'claude-code': [knownPlan('claude-code', 'Max (20x)')], codex: [knownPlan('codex', 'Pro')] },
  // Cursor's turns are all unpriced, so the value reads as a floor; OpenCode and pi have no plan and are left out.
  mixed: { 'claude-code': [knownPlan('claude-code', 'Max (5x)')], cursor: [knownPlan('cursor', 'Pro')] },
  'all-time': { 'claude-code': [knownPlan('claude-code', 'Max (20x)')], codex: [knownPlan('codex', 'Plus')], cursor: [knownPlan('cursor', 'Pro')] },
}

/** Prices the person set, per fixture (`usage.plan-costs`): Antigravity reports no plan name, so its price is entered. */
export const SET_PLANS: Record<string, Record<string, number>> = { mixed: { antigravity: 20 } }

// ---- the context meter ----

export const CONTEXTS: Record<string, ContextView | null> = {
  normal: { window: 200_000, used: 61_240, compacted: false, autoCompactAt: 167_000 },
  'near-full': { window: 272_000, used: 236_900, compacted: false, autoCompactAt: 244_800 },
  compacted: { window: 200_000, used: null, compacted: true, autoCompactAt: 167_000 },
  'no-compact': { window: 1_000_000, used: 318_400, compacted: false, autoCompactAt: null },
  unreported: null,
}
