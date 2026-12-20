import { expect, test } from 'bun:test'
import type { UsageFigures, UsageRow, UsageSummaryResult } from '../../../../packages/kybern-client/src/types.ts'
import { summaryReport } from './summary.ts'

const figures = (turns: number, input: number, output: number, priced: number, unpriced = 0): UsageFigures => ({
  turns,
  partial_turns: 0,
  tokens: { input, cache_read: input / 2, cache_write: 0, output },
  cost: { model_priced_usd: priced, provider_reported_usd: 0, unpriced_turns: unpriced },
})
const row = (key: string, f: UsageFigures, extra: Partial<UsageRow> = {}): UsageRow => ({ key, turns: f.turns, usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }, cost_usd: 0, figures: f, ...extra })

test('a current daemon fills the whole report from one answer', () => {
  const parent = figures(3, 1_000, 100, 0.5)
  const summary: UsageSummaryResult = {
    rows: [row('t1', parent, { label: ' Fix login ', provider: 'claude-code', with_subagents: { subagents: 2, figures: figures(3, 4_000, 300, 1.25) } }), row('t2', figures(1, 50, 5, 0, 1))],
    total: row('total', figures(4, 4_050, 305, 1.25, 1)),
    days: [{ day: '2026-12-01', tokens: 10 }, { day: '2026-12-19', tokens: 4_345 }],
    first_day: '2026-12-01',
    agents: [{ provider: 'claude-code', figures: figures(4, 4_050, 305, 1.25, 1) }],
  }
  const view = summaryReport({ period: 'all', group: 'thread', summary, end: '2026-12-20', names: {}, title: () => 'Known title' })
  expect([view.start, view.days.length, view.agents.length, view.total.cost.unpricedTurns]).toEqual(['2026-12-01', 2, 1, 1])
  expect(view.rows.map(r => [r.label, r.provider, r.withSubagents?.subagents])).toEqual([['Fix login', 'claude-code', 2], ['Known title', undefined, undefined]])
  expect(view.rows[0]!.own.tokens).toEqual({ input: 1_000, cacheRead: 500, cacheWrite: 0, output: 100, reasoning: null })
})

test('an older daemon: input gains its cache back, and the chart and agents come from their own answers', () => {
  const legacy = (key: string): UsageRow => ({ key, turns: 2, usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 80, cache_write_tokens: 10 }, cost_usd: 0.3 })
  const answer = (rows: UsageRow[]): UsageSummaryResult => ({ rows, total: legacy('total') })
  const view = summaryReport({ period: '7', group: 'model', summary: answer([legacy('(default)')]), daily: answer([legacy('2026-12-18')]), agents: answer([legacy('codex')]), end: '2026-12-20', names: {} })
  expect([view.start, view.rows[0]!.label, view.rows[0]!.own.tokens.input, view.total.cost.providerReported]).toEqual(['2026-12-14', 'Default model', 100, 0.3])
  expect([view.days, view.agents.map(a => a.provider)]).toEqual([[{ day: '2026-12-18', tokens: 105 }], ['codex']])
})
