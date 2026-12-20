// `usage.summary` as the Usage page's view model (`report.ts`). A current daemon prices every turn and sends the
// figures, the daily series and every agent's usage in one answer; an older one sends only its own legacy totals.
import type { ProviderKind, UsageFigures as WireFigures, UsageGroup, UsageRow, UsageSummaryResult } from '../../../../packages/kybern-client/src/types.ts'
import { NO_USAGE, type UsageFigures, type UsagePeriod, type UsageReportView } from './report.ts'

/** A daemon from before priced figures: one answer per grouping, the daily rows and the agents asked separately. */
export const isLegacySummary = (result: UsageSummaryResult) => !result.total.figures

/** The wire's figures as the view's. */
export function viewFigures(f: WireFigures): UsageFigures {
  return {
    turns: f.turns,
    partialTurns: f.partial_turns,
    tokens: { input: f.tokens.input, cacheRead: f.tokens.cache_read, cacheWrite: f.tokens.cache_write, output: f.tokens.output, reasoning: f.tokens.reasoning ?? null },
    cost: {
      modelPriced: f.cost.model_priced_usd,
      providerReported: f.cost.provider_reported_usd,
      reportedBy: f.cost.reported_by ?? [],
      unpricedTurns: f.cost.unpriced_turns,
      cacheSavings: f.cost.cache_savings_usd ?? null,
    },
  }
}

/**
 * An older daemon's row: its input excludes the cache, every cost is the agent's own figure (Claude Code's included),
 * and nothing is marked partial or unpriced.
 */
function legacyFigures(r: UsageRow): UsageFigures {
  return {
    ...NO_USAGE,
    turns: r.turns,
    tokens: { input: r.usage.input_tokens + r.usage.cache_read_tokens + r.usage.cache_write_tokens, cacheRead: r.usage.cache_read_tokens, cacheWrite: r.usage.cache_write_tokens, output: r.usage.output_tokens, reasoning: null },
    cost: { ...NO_USAGE.cost, providerReported: r.cost_usd },
  }
}

const rowFigures = (r: UsageRow) => r.figures ? viewFigures(r.figures) : legacyFigures(r)
const processed = (f: UsageFigures) => f.tokens.input + f.tokens.output

export interface SummaryInput {
  period: UsagePeriod
  group: UsageGroup
  /** The answer for the grouping. */
  summary: UsageSummaryResult
  /** Older daemons only: the same period by day and by agent. */
  daily?: UsageSummaryResult
  agents?: UsageSummaryResult
  /** Today, `YYYY-MM-DD` UTC. */
  end: string
  /** Agent names, for agent rows. */
  names: Record<string, string>
  /** Thread titles the app knows, for an older daemon's thread rows. */
  title?: (threadId: string) => string | undefined
  /** The agent a thread ran on, for an older daemon's thread rows. */
  providerOf?: (threadId: string) => ProviderKind | undefined
}

export function summaryReport(input: SummaryInput): UsageReportView {
  const { period, group, summary, end, names } = input
  const rows = [...summary.rows].sort((a, b) => group === 'day' ? b.key.localeCompare(a.key) : processed(rowFigures(b)) - processed(rowFigures(a)))
  const daily = summary.days ?? input.daily?.rows.map(r => ({ day: r.key, tokens: processed(rowFigures(r)) })) ?? []
  const first = summary.first_day ?? daily.reduce<string>((min, d) => d.day < min ? d.day : min, end)
  const back = new Date(`${end}T00:00:00Z`)
  back.setUTCDate(back.getUTCDate() - Number(period === 'all' ? 0 : period) + 1)
  const agents = summary.agents?.map(a => ({ provider: a.provider, figures: viewFigures(a.figures) }))
    ?? input.agents?.rows.map(r => ({ provider: r.key as ProviderKind, figures: rowFigures(r) }))
    ?? []
  return {
    period,
    group,
    total: rowFigures(summary.total),
    start: period === 'all' ? (first < end ? first : end) : back.toISOString().slice(0, 10),
    end,
    days: daily,
    agents,
    unreadableTurns: summary.unreadable_turns ?? 0,
    rows: rows.map(r => {
      const provider = r.provider ?? (group === 'provider' ? r.key as ProviderKind : group === 'thread' ? input.providerOf?.(r.key) : undefined)
      const label = group === 'provider' ? names[r.key] ?? r.key
        : group === 'model' ? (r.key === '(default)' ? 'Default model' : r.key)
        : group === 'thread' ? r.label?.trim() || input.title?.(r.key)?.trim() || 'Untitled thread'
        : r.key
      return {
        key: r.key,
        label,
        ...(provider ? { provider } : {}),
        own: rowFigures(r),
        ...(r.with_subagents ? { withSubagents: { subagents: r.with_subagents.subagents, figures: viewFigures(r.with_subagents.figures) } } : {}),
      }
    }),
  }
}

/** The agents with a turn in an agent-grouped answer; an older daemon's rows are keyed by agent. */
export function agentsWithTurns(result: UsageSummaryResult): ProviderKind[] {
  if (result.agents) return result.agents.filter(a => a.figures.turns > 0).map(a => a.provider)
  return result.rows.filter(r => r.turns > 0).map(r => r.key as ProviderKind)
}
