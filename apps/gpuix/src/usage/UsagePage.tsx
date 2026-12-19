import { N } from '../nav/glyphs.ts'
import { ProblemLine } from '../problems/Line.tsx'
import { resolveAction } from '../problems/actions.ts'
import { asError } from '../../../../packages/kybern-client/src/problem.ts'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { PROVIDER_NAMES, limitLabel, limitLeftLabel, limitPace, limitUsed, limitTone, resetIn, staleCaption, staleFix, updatedAgo } from '@/lib/providerUsage'
import { accountsOfKind, limitsForAccount } from '@/lib/accountUi'
import type { AccountSummary, ProviderKind, UsageLimitsResult, UsageGroup, UsageRow, UsageSummaryResult, ProviderLimits } from '../../../../packages/kybern-client/src/types.ts'
import { getClient, useApp, type StateThread } from '../state.ts'
import { askLimits } from '../nav/live.ts'
import { getNav, useNav } from '../nav/store.ts'
import { Menu, MenuItem } from '../nav/overlay.tsx'
import { ink, Label, ProviderMark, useTheme } from '../ui.tsx'
import { LimitFill } from './AccountMark.tsx'
import { column, row } from './controls.tsx'
import { Button } from '../kit/Button.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { usageReportSections } from './UsageReport.tsx'
import { knownPlan, NO_USAGE, type KnownPlan, type UsageFigures, type UsagePeriod, type UsageReportView } from './report.ts'

const PERIODS = [['7', 'Last 7 days'], ['30', 'Last 30 days'], ['all', 'All time']] as const
type Period = UsagePeriod
type Loaded = { scope: string; revision: number; period: Period; group: UsageGroup; summary: UsageSummaryResult; daily: UsageSummaryResult; agents: UsageSummaryResult; end: string }

export function UsagePage() {
  const t = useTheme()
  const connection = useApp(s => s.status)
  const running = useApp(s => s.threads.filter(t => t.status === 'running').length)
  const limits = useNav(s => s.limits)
  const refreshing = useNav(s => s.limitsRefreshing.length > 0)
  const [accounts, setAccounts] = useState<AccountSummary[]>([])
  const [accountLimits, setAccountLimits] = useState<ProviderLimits[]>([])
  const [accountRevision, refreshAccounts] = useState(0)
  useEffect(() => {
    const client = getClient()
    if (connection !== 'open' || !client) return
    let canceled = false
    const unsubscribe = client.onNotification('usage.limits.changed', event => { if (!canceled) setAccountLimits((event as UsageLimitsResult).accounts ?? []) })
    void client.call('providers.accounts.list', {}).then(r => { if (!canceled) setAccounts(r.accounts) }, () => {})
    void client.call('usage.limits', { cached: true, all_accounts: true, ...(accountRevision > 0 ? { refresh: true } : {}) }).then(r => { if (!canceled) setAccountLimits(r.accounts ?? []) }, () => {})
    return () => { canceled = true; unsubscribe() }
  }, [connection, accountRevision])
  const groups = [...new Set([...limits.map(l => l.provider), ...accountLimits.map(l => l.provider)])].flatMap(kind => {
    const own = accountsOfKind(accounts, kind)
    const cards: { entry: ProviderLimits | undefined; account: AccountSummary | undefined }[] = own.length < 2 ? [{ entry: limits.find(l => l.provider === kind), account: own[0] }] : own.map(account => ({ entry: limitsForAccount(account, accountLimits, limits), account }))
    const found = cards.filter((c): c is { entry: ProviderLimits; account: AccountSummary | undefined } => !!c.entry?.limits.length)
    return found.length ? [{ kind, cards: found }] : []
  })
  const newest = [...limits, ...accountLimits].reduce<string | undefined>((last, entry) => entry.updated_at && (!last || entry.updated_at > last) ? entry.updated_at : last, undefined)
  const [period, setPeriod] = useState<Period>('30')
  const [group, setGroup] = useState<UsageGroup>('provider')
  const [revision, refresh] = useState(0)
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [failure, setFailure] = useState<{ scope: string; error: Error } | null>(null)
  const [entryPlayed, setEntryPlayed] = useState(false)
  const [entryMotion] = useState(() => !getNav().keyboardNav)
  // The breakdown table rises in when a pointer switches Agent / Model / Day (`t-pane`); the headline numbers swap when a pointer changes the range.
  const [panePlay, setPanePlay] = useState(false)
  const statSalt = useRef(0)
  const previousRunning = useRef(running)
  useEffect(() => { if (running < previousRunning.current) refresh(n => n + 1); previousRunning.current = running }, [running])
  const scope = `${connection}:${period}:${group}`
  useEffect(() => {
    if (connection !== 'open') return
    let canceled = false
    const now = new Date()
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
    start.setUTCDate(start.getUTCDate() - Number(period === 'all' ? 30 : period) + 1)
    const since = period === 'all' ? undefined : start.toISOString()
    const client = getClient()!
    const summary = client.call('usage.summary', { group_by: group, since })
    const daily = group === 'day' ? summary : client.call('usage.summary', { group_by: 'day', since })
    // The subscription value prices each agent by its own plan, whatever the grouping.
    const agents = group === 'provider' ? summary : client.call('usage.summary', { group_by: 'provider', since })
    void Promise.all([summary, daily, agents]).then(([summary, daily, agents]) => {
      if (!canceled) { setLoaded({ scope, revision, period, group, summary, daily, agents, end: now.toISOString().slice(0, 10) }); setFailure(null) }
    }, e => { if (!canceled) setFailure({ scope, error: asError(e) }) })
    return () => { canceled = true }
  }, [scope, period, group, revision, connection])
  const data = loaded?.scope === scope ? loaded : null
  const error = failure?.scope === scope ? failure.error : null
  const loading = (!data || data.revision !== revision) && !error
  // The headline numbers keep the last answer while the next one loads, so they can swap instead of vanishing.
  const stats = data ?? loaded
  const threads = useApp(s => s.threads)
  // Entry only: once the first set of bars has painted, neither virtual remounts
  // nor period/group switches can replay the grow animation.
  useEffect(() => {
    if (!data || entryPlayed) return
    const timer = setTimeout(() => setEntryPlayed(true), 260)
    return () => clearTimeout(timer)
  }, [data, entryPlayed])
  useEffect(() => {
    if (!panePlay || !data) return
    const timer = setTimeout(() => setPanePlay(false), 700)
    return () => clearTimeout(timer)
  }, [panePlay, data])
  // A period chosen from the keyboard also settles the daily bars at once (`keyedPeriod`); a pointer change slides them to the new heights.
  const keyedPeriod = useRef(false)
  const changePeriod = (p: Period) => { keyedPeriod.current = getNav().keyboardNav; if (keyedPeriod.current) statSalt.current++; setEntryPlayed(true); setPeriod(p) }
  const changeGroup = (g: UsageGroup, byKey = false) => { keyedPeriod.current = byKey || getNav().keyboardNav; setEntryPlayed(true); setGroup(g); setPanePlay(!byKey && !getNav().keyboardNav) }
  const refreshAll = () => { refresh(n => n + 1); refreshAccounts(n => n + 1); askLimits(true) }
  const sections: { key: string; content: ReactNode }[] = [
    { key: 'toolbar', content: <div style={{ ...row, justifyContent: 'space-between', gap: 16 }}>
      <Menu testId="usage-period" trigger={() => <Button chevron>{PERIODS.find(p => p[0] === period)![1]}</Button>}>
        {PERIODS.map(([value, label]) => <MenuItem key={value} id={value} label={label} checked={period === value} testId={`usage-period-${value}`} onSelect={() => changePeriod(value)} />)}
      </Menu>
      <Segmented aria-label="Group by" value={group} options={[{ value: 'provider', label: 'Agent' }, { value: 'model', label: 'Model' }, { value: 'day', label: 'Day' }, { value: 'thread', label: 'Thread' }]} onChange={v => changeGroup(v as UsageGroup)} testId="usage-group" />
      <Button testId="usage-refresh" variant="ghost" icon={N.refresh} label="Refresh" disabled={loading} onClick={refreshAll}>{loading && data ? 'Refreshing…' : 'Refresh'}</Button>
    </div> },
  ]
  if (groups.length) {
    sections.push({ key: 'limits-heading', content: <Heading title="Account limits" detail={refreshing ? 'Updating…' : newest ? `Updated ${updatedAgo(newest, Date.now())}` : undefined} /> })
    for (const group of groups) sections.push({ key: `limits-${group.kind}`, content: <div style={{ ...column, gap: 10 }}><div style={row}><ProviderMark kind={group.kind} size={14} /><Label color={t.textSecondary} size={12} weight={500}>{PROVIDER_NAMES[group.kind] ?? group.kind}</Label></div><div style={{ ...row, width: '100%', alignItems: 'stretch', flexWrap: 'wrap', gap: 14 }}>{group.cards.map(({ entry, account }) => <LimitCard key={account?.provider.instance ?? 'default'} entry={entry} account={account} showDefault={group.cards.length > 1} play={entryMotion} />)}</div></div> })
  }
  if (loading && !stats) sections.push({ key: 'loading', content: <div role="status" style={{ ...column, gap: 16 }}><Label color={t.textSecondary} size={12}>Loading usage…</Label><div style={{ height: 150, borderRadius: 10, backgroundColor: t.buttonSecondary }} /></div> })
  if (error) sections.push({ key: 'error', content: <div role="alert" style={{ ...column, gap: 10 }}><ProblemLine error={error} action={data ? 'refresh usage' : 'load usage'} retry={refreshAll} testId="usage-problem" />{data && <Label color={t.textSecondary}>Showing the last loaded totals.</Label>}</div> })
  if (stats) {
    const view = summaryReport(stats, threads)
    sections.push(...usageReportSections(view, { salt: statSalt.current, grow: entryMotion && !entryPlayed, instant: keyedPeriod.current, pane: panePlay }, () => changePeriod('all'), knownPlans(accounts, accountLimits, limits)))
  }
  return <div testId="page-usage" style={{ ...column, flexGrow: 1, minHeight: 0 }}><virtual-list testId="usage-scroll" style={{ flexGrow: 1, minHeight: 0 }} estimatedItemHeight={140}>{sections.map(({ key, content }) => <div key={key} style={{ ...row, width: '100%', justifyContent: 'center', paddingLeft: 40, paddingRight: 40, paddingTop: key === 'toolbar' ? 26 : key.startsWith('row-') ? 0 : key === 'mix' ? 20 : 28, paddingBottom: key === 'note' ? 64 : 0 }}><div style={{ ...column, flexGrow: 1, flexBasis: 0, width: '100%', maxWidth: 960 }}>{content}</div></div>)}</virtual-list></div>
}

/**
 * The plans Kybern read for each agent: every account's plan (the limits read first, then the sign-in), one per
 * account, so the same login on two instances counts once. Without accounts, the agent's own login in the shell.
 */
function knownPlans(accounts: readonly AccountSummary[], accountLimits: readonly ProviderLimits[], limits: readonly ProviderLimits[]): Partial<Record<ProviderKind, KnownPlan[]>> {
  const kinds = new Set<ProviderKind>([...accounts.map(a => a.provider.kind), ...limits.map(l => l.provider)])
  const known: Partial<Record<ProviderKind, KnownPlan[]>> = {}
  for (const kind of kinds) {
    const own = accountsOfKind(accounts, kind)
    const seen = new Set<string>()
    const names = own.length
      ? own.flatMap(account => {
        // As the limit cards: one account reads the agent's own entry.
        const entry = own.length < 2 ? limits.find(l => l.provider === kind) : limitsForAccount(account, accountLimits, limits)
        const name = entry?.plan ?? account.identity?.plan
        const who = account.key ?? account.provider.instance
        if (!name || seen.has(who)) return []
        seen.add(who)
        return [name]
      })
      : [limits.find(l => l.provider === kind)?.plan].filter((name): name is string => !!name)
    if (names.length) known[kind] = names.map(name => knownPlan(kind, name))
  }
  return known
}

function Heading({ title, detail }: { title: string; detail?: string }) { const t = useTheme(); return <div style={{ ...row, justifyContent: 'space-between' }}><Label color={t.text} size={14} weight={600}>{title}</Label>{detail && <Label color={t.textSecondary} size={12}>{detail}</Label>}</div> }
function LimitCard({ entry, account, showDefault, play }: { entry: ProviderLimits; account?: AccountSummary; showDefault: boolean; /** The bars grow in when the page was opened by pointer. */ play: boolean }) {
  const t = useTheme(); const now = Date.now(); const signIn = resolveAction(staleFix(entry), {}, 'usage-sign-in')
  return <div style={{ ...column, flexBasis: 248, flexGrow: 1, gap: 16, padding: 16, borderWidth: 1, borderColor: t.border, borderRadius: 12 }}><div style={row}><ProviderMark kind={entry.provider} size={20} /><Label color={t.text} size={13} weight={500} style={{ flexGrow: 1 }}>{account?.name ?? 'CLI account'}</Label>{showDefault && account?.is_default && <Label color={t.textSecondary} size={11}>Default</Label>}<Label color={t.textSecondary} size={12}>{entry.plan ?? account?.identity?.plan ?? ''}</Label></div>{entry.limits.map((limit, i) => {
    const used = limitUsed(limit, now); const pace = limitPace(limit, now); const reset = resetIn(limit.resets_at, now)
    return <div key={i} style={{ ...column, gap: 7 }}><div style={{ ...row, justifyContent: 'space-between' }}><Label color={t.text} size={12}>{limitLabel(limit, entry.provider)}</Label><Label color={t.textSecondary} size={12}>{limitLeftLabel(limit, now)}</Label></div>{used !== null && <div style={{ position: 'relative', height: 4, backgroundColor: ink(t, .1), borderRadius: 2 }}><LimitFill left={Math.max(0, 100 - used)} play={play} color={limitTone(used) === 'critical' ? t.red : limitTone(used) === 'warning' ? t.warning : ink(t, .65)} />{pace && <div style={{ position: 'absolute', left: 0, top: -3, height: 10, width: `${pace.evenLeft}%`, borderRightWidth: 1, borderColor: ink(t, .45) }} />}</div>}{reset !== null && <div style={{ ...row, justifyContent: 'space-between' }}><Label color={t.textSecondary} size={11}>{reset}</Label>{pace && <Label color={pace.short ? t.warning : t.textSecondary} size={11}>{pace.label}</Label>}</div>}</div>
  })}{staleCaption(entry, now) && <Label color={t.textSecondary} size={11}>{staleCaption(entry, now)}</Label>}{signIn && <div testId={signIn.testId} onClick={signIn.onClick} style={{ alignSelf: 'flex-start', cursor: 'pointer' }}><Label color={t.text} size={12} weight={500}>{signIn.label}</Label></div>}</div>
}

/**
 * Today's `usage.summary` as the report's view model, until the daemon sends per-turn token records and priced costs.
 * Every cost is the agent's own figure, input is the sum of the three input counts, and nothing is partial or unpriced.
 */
function summaryReport(loaded: Loaded, threads: readonly StateThread[]): UsageReportView {
  const { period, group } = loaded
  const figures = (r: UsageRow): UsageFigures => ({
    ...NO_USAGE,
    turns: r.turns,
    tokens: { input: r.usage.input_tokens + r.usage.cache_read_tokens + r.usage.cache_write_tokens, cacheRead: r.usage.cache_read_tokens, cacheWrite: r.usage.cache_write_tokens, output: r.usage.output_tokens, reasoning: null },
    cost: { ...NO_USAGE.cost, providerReported: r.cost_usd },
  })
  const processed = (r: UsageRow) => r.usage.input_tokens + r.usage.cache_read_tokens + r.usage.cache_write_tokens + r.usage.output_tokens
  const rows = [...loaded.summary.rows].sort((a, b) => group === 'day' ? b.key.localeCompare(a.key) : processed(b) - processed(a))
  const end = loaded.end
  const first = loaded.daily.rows.reduce<string>((min, r) => r.key < min ? r.key : min, end)
  const back = new Date(`${end}T00:00:00Z`)
  back.setUTCDate(back.getUTCDate() - Number(period === 'all' ? 0 : period) + 1)
  const title = (key: string) => threads.find(t => t.id === key)?.title?.trim() || 'Untitled thread'
  const providerOf = (key: string): { provider?: ProviderKind } => {
    const kind = group === 'provider' ? key as ProviderKind : group === 'thread' ? threads.find(t => t.id === key)?.provider.kind : undefined
    return kind ? { provider: kind } : {}
  }
  return {
    period,
    group,
    total: figures(loaded.summary.total),
    start: period === 'all' ? first : back.toISOString().slice(0, 10),
    end,
    days: loaded.daily.rows.map(r => ({ day: r.key, tokens: processed(r) })),
    agents: loaded.agents.rows.map(r => ({ provider: r.key as ProviderKind, figures: figures(r) })),
    rows: rows.map(r => ({
      key: r.key,
      label: group === 'provider' ? PROVIDER_NAMES[r.key] ?? r.key : group === 'model' ? (r.key === '(default)' ? 'Default model' : r.key) : group === 'thread' ? title(r.key) : r.key,
      ...providerOf(r.key),
      own: figures(r),
    })),
  }
}
