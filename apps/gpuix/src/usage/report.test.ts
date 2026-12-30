import { describe, expect, test } from 'bun:test'
import { contextFigures } from './context.ts'
import { CONTEXTS, figures, mixed } from './fixtures.ts'
import { agentPlans, carryPlanCost, carryTarget, chartBars, costText, dollars, knownPlan, modelTurnsText, multipleText, noteText, partialText, periodDays, planValue, readLive, tokenCount, unreadableText } from './report.ts'

describe('cost text', () => {
  test('a row with no priced turn reads Not priced, never $0.00 or <$0.01', () => {
    expect(costText(figures({ turns: 37, input: 9.8, cached: 0, output: 0.2, unpriced: 37 }))).toEqual({ text: 'Not priced', missing: true, unpriced: null })
  })
  test('a partly priced row shows its estimate and how many turns are left out', () => {
    expect(costText(figures({ turns: 12, input: 2, cached: 1, output: 0.1, priced: 2.18, unpriced: 4 }))).toEqual({ text: '$2.18', missing: false, unpriced: '4 turns not priced' })
    expect(costText(figures({ turns: 2, input: 1, cached: 0, output: 0, priced: 0.4, unpriced: 1 })).unpriced).toBe('1 turn not priced')
  })
  test('a row whose every turn has an unpriced part still shows its dollars, with the count, as the headline does', () => {
    expect(costText(figures({ turns: 3, input: 1, cached: 0, output: 0, priced: 1.5, unpriced: 3 }))).toEqual({ text: '$1.50', missing: false, unpriced: '3 turns not priced' })
  })
  test('a priced amount under a cent is <$0.01; a priced zero is $0.00', () => {
    expect(costText(figures({ turns: 1, input: 0.001, cached: 0, output: 0, priced: 0.004 })).text).toBe('<$0.01')
    expect(costText(figures({ turns: 1, input: 0.001, cached: 0, output: 0, priced: 0 })).text).toBe('$0.00')
  })
  test('dollars drop the cents from $10,000', () => {
    expect([dollars(1284.1), dollars(12_840.4)]).toEqual(['$1,284.10', '$12,840'])
  })
  test('the note is one sentence: who reported their own cost, and what input counts', () => {
    expect(noteText(mixed.total.cost, { opencode: 'OpenCode', pi: 'pi' })).toBe('OpenCode and pi reported their own cost; input includes cache reads and writes.')
    expect(noteText(figures({ turns: 1, input: 1, cached: 0, output: 0, reported: 2, reportedBy: ['opencode'] }).cost, { opencode: 'OpenCode' })).toBe('OpenCode reported its own cost; input includes cache reads and writes.')
    expect(noteText(figures({ turns: 1, input: 1, cached: 0, output: 0, priced: 3 }).cost, {})).toBe('Input includes cache reads and writes.')
  })
})

test('partial turns are counted in the tip', () => {
  expect(partialText(figures({ turns: 40, input: 1, cached: 0, output: 0, partial: 3 }))).toBe('3 partial turns: counts may be low')
  expect(partialText(figures({ turns: 40, input: 1, cached: 0, output: 0 }))).toBeNull()
})

test('token counts reach billions', () => {
  expect([tokenCount(950), tokenCount(9_400), tokenCount(12_400), tokenCount(3_200_000), tokenCount(184_000_000), tokenCount(1_840_000_000)]).toEqual(['950', '9.4k', '12k', '3.2M', '184M', '1.84B'])
})

describe('all time means all time', () => {
  const view = { period: 'all' as const, start: '2026-06-03', end: '2026-12-19', days: [{ day: '2026-06-03', tokens: 5 }, { day: '2026-12-19', tokens: 7 }], unreadableTurns: 0 }
  test('the chart covers the whole history, a bar a month past 26 weeks', () => {
    const { bars, unit } = chartBars(view)
    expect(unit).toBe('month')
    expect([bars[0]!.key, bars.at(-1)!.key, bars.length]).toEqual(['2026-06-01', '2026-12-01', 7])
    expect([bars[0]!.tokens, bars.at(-1)!.tokens]).toEqual([5, 7])
  })
  test('a few weeks of history show a bar a week, the last one ending today', () => {
    const { bars, unit } = chartBars({ ...view, start: '2026-10-20' })
    expect(unit).toBe('week')
    expect(bars.at(-1)!.key).toBe('2026-12-13')
    expect(bars.at(-1)!.tokens).toBe(7)
  })
  const claude = figures({ turns: 10, input: 1, cached: 0, output: 0, priced: 2000, unpriced: 2 })
  test('the subscription value counts every day since the first turn', () => {
    expect(periodDays(view)).toBe(200)
    const value = planValue({ ...view, group: 'provider', rows: [], total: claude, agents: [{ provider: 'claude-code', figures: claude }] }, agentPlans(['claude-code'], {}, { 'claude-code': 300 }))!
    expect(value.planCost).toBe(2000)
    expect(value.multiple).toBe(1)
    expect(value.atLeast).toBe(true)
  })
  test('without a priced turn there is no value to show', () => {
    const unpriced = figures({ turns: 3, input: 1, cached: 0, output: 0, unpriced: 3 })
    expect(planValue({ ...view, group: 'provider', rows: [], total: unpriced, agents: [{ provider: 'cursor', figures: unpriced }] }, agentPlans(['cursor'], {}, { cursor: 200 }))).toBeNull()
  })
})

describe('a plan price per agent', () => {
  test('only plans of agents with a turn in the period count', () => {
    const claude = figures({ turns: 10, input: 1, cached: 0, output: 0, priced: 70 })
    const view = { period: '7' as const, start: '2026-12-13', end: '2026-12-19', days: [], group: 'provider' as const, rows: [], total: claude, agents: [{ provider: 'claude-code' as const, figures: claude }], unreadableTurns: 0 }
    const value = planValue(view, agentPlans(['claude-code'], { 'claude-code': [knownPlan('claude-code', 'Max (5x)')], codex: [knownPlan('codex', 'Pro')] }, {}))!
    expect(value.planCost).toBeCloseTo(100 * 7 / 30)
  })
  test('a multiple below a tenth reads <0.1×', () => {
    expect([multipleText(0.005), multipleText(0.1), multipleText(4.24), multipleText(31.4)]).toEqual(['<0.1×', '0.1×', '4.2×', '31×'])
  })
  test('a plan Kybern read is priced by its name; a price the person set wins', () => {
    expect([knownPlan('claude-code', 'Max (20x)').monthly, knownPlan('codex', 'Plus').monthly, knownPlan('codex', 'Team').monthly]).toEqual([200, 20, null])
    const plans = agentPlans(['claude-code', 'codex', 'opencode'], { 'claude-code': [knownPlan('claude-code', 'Max (5x)')], codex: [knownPlan('codex', 'Plus')] }, { codex: 25 })
    expect(plans).toEqual([
      { provider: 'claude-code', monthly: 100, source: 'account', name: 'Max (5x)' },
      { provider: 'codex', monthly: 25, source: 'set', name: 'Plus' },
      { provider: 'opencode', monthly: null, source: null, name: null },
    ])
  })
  test('the multiple is the planned agents’ estimate over their plans; agents without one are left out', () => {
    // mixed (7 days): Claude Code $61.27 on Max (5x), Grok Build unpriced on Pro, Antigravity $2.18 at a set $20.
    const value = planValue(mixed, agentPlans(mixed.agents.map(a => a.provider), { 'claude-code': [knownPlan('claude-code', 'Max (5x)')], cursor: [knownPlan('cursor', 'Pro')] }, { antigravity: 20 }))!
    expect(value.spent).toBeCloseTo(63.45)
    expect(value.planCost).toBeCloseTo(140 * 7 / 30)
    expect(value.leftOut).toEqual(['opencode', 'pi'])
    expect(value.atLeast).toBe(true)
  })
})

describe('context meter', () => {
  test('an unknown size after compaction shows no stale number', () => {
    const f = contextFigures(CONTEXTS.compacted!)
    expect(f.percent).toBeNull()
    expect(f.caption).toBe('Compacted. The new size shows after the next turn.')
    expect(f.tick).toBeCloseTo(0.835)
  })
  test('the auto-compact tick reads plainly', () => {
    const f = contextFigures(CONTEXTS['near-full']!)
    expect([Math.round(f.percent!), f.tone, f.compactAt]).toEqual([87, 'warning', '245k'])
    expect(contextFigures({ ...CONTEXTS.normal!, autoCompactAt: 250_000 }).tick).toBeNull()
  })
})

describe('the old single plan price carries over', () => {
  test('to Claude Code when Kybern knows no priced Claude Code plan and none is set', () => {
    expect(carryPlanCost(200, { codex: 20 }, 'claude-code', undefined)).toEqual({ codex: 20, 'claude-code': 200 })
    expect(carryPlanCost('100', {}, 'claude-code', [knownPlan('claude-code', 'Enterprise')])).toEqual({ 'claude-code': 100 })
  })
  test('not over a plan read from its accounts or a price already set', () => {
    expect(carryPlanCost(200, {}, 'claude-code', [knownPlan('claude-code', 'Max (20x)')])).toBeNull()
    expect(carryPlanCost(200, { 'claude-code': 100 }, 'claude-code', undefined)).toBeNull()
    expect(carryPlanCost(200, { codex: 25 }, 'codex', undefined)).toBeNull()
    expect(carryPlanCost(null, {}, 'claude-code', undefined)).toBeNull()
  })
  test('with a Claude Code account, only after a live read of its limits', () => {
    expect(carryTarget({ claudeAccount: true, claudeRead: false, agentsWithTurns: ['claude-code'] })).toBeNull()
    expect(carryTarget({ claudeAccount: true, claudeRead: true, agentsWithTurns: ['claude-code', 'codex'] })).toBe('claude-code')
    expect([readLive({ source: 'live' }), readLive({ source: 'live', stale: 'from_last_run' }), readLive({ source: 'stored' }), readLive({ source: 'live', stale: 'throttled' })]).toEqual([true, false, false, true])
  })
  test('to the one agent with turns, else Claude Code', () => {
    expect(carryTarget({ claudeAccount: false, claudeRead: false, agentsWithTurns: null })).toBeNull()
    expect(carryTarget({ claudeAccount: false, claudeRead: false, agentsWithTurns: ['codex'] })).toBe('codex')
    expect(carryTarget({ claudeAccount: true, claudeRead: true, agentsWithTurns: ['codex'] })).toBe('codex')
    expect(carryTarget({ claudeAccount: false, claudeRead: false, agentsWithTurns: ['codex', 'cursor'] })).toBe('claude-code')
    expect(carryTarget({ claudeAccount: false, claudeRead: false, agentsWithTurns: [] })).toBe('claude-code')
  })
})

describe('notes', () => {
  test('the Model breakdown says a turn counts once per model, only when its turns add up to more than the total', () => {
    const one = figures({ turns: 1, input: 1, cached: 0, output: 0, priced: 1 })
    const rows = [{ key: 'a', label: 'a', own: one }, { key: 'b', label: 'b', own: one }]
    expect(modelTurnsText({ group: 'model', rows, total: one })).toBe('A turn that used more than one model counts once for each.')
    expect(modelTurnsText({ group: 'model', rows: rows.slice(0, 1), total: one })).toBeNull()
    expect(modelTurnsText({ group: 'provider', rows, total: one })).toBeNull()
  })
  test('unreadable turns say the totals may be low', () => {
    expect(unreadableText(0)).toBeNull()
    expect(unreadableText(2)).toBe('2 turns couldn’t be read, so the totals may be low. Update Kybern to include them.')
  })
})
