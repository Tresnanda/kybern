// The Usage page's report, drawn from a `UsageReportView` (`report.ts`) and nothing else: the headline numbers, the
// token mix, subscription value, the activity chart and the breakdown. `UsagePage` owns loading, the toolbar and the
// account limits, and lays these sections out in its virtual list.
import { useEffect, useState, type ReactNode } from 'react'
import type { ProviderKind, UsageGroup } from '../../../../packages/kybern-client/src/types.ts'
import { PROVIDER_NAMES } from '@/lib/providerUsage'
import { Menu, MenuItem, Tip } from '../nav/overlay.tsx'
import { ink, Label, ProviderMark, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { Rise, SwapOnChange } from '../motion/kit.tsx'
import { DURATION, EASE } from '../motion/tokens.ts'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { load, save as savePreference } from '../pulls/persist.ts'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { column, row } from './controls.tsx'
import { agentPlans, axisLabels, chartBars, costText, dollars, modelTurnsText, multipleText, noteText, partialText, planValue, processed, tokenCount, uncachedInput, unreadableText, type KnownPlan, type UsageFigures, type UsageReportView, type UsageRowView } from './report.ts'

export interface ReportMotion {
  /** Bumped for a keyboard change: the headline numbers show at once instead of swapping. */
  salt: number
  /** The bars grow in from empty (the first load by pointer). */
  grow: boolean
  /** The bars settle at once (a keyboard change). */
  instant: boolean
  /** The breakdown rises in (a pointer switched the grouping). */
  pane: boolean
}

/**
 * The report as the page's virtual-list sections, in order. `known` holds the plans Kybern read from each agent's
 * accounts, which price the subscription value unless the person set a price.
 */
export function usageReportSections(view: UsageReportView, motion: ReportMotion, onShowAll: () => void, known: Partial<Record<ProviderKind, readonly KnownPlan[]>> = {}): { key: string; content: ReactNode }[] {
  if (view.total.turns === 0) return [{ key: 'empty', content: <Empty all={view.period === 'all'} onShowAll={onShowAll} /> }]
  const sections: { key: string; content: ReactNode }[] = [
    { key: 'stats', content: <Headline figures={view.total} salt={motion.salt} /> },
  ]
  sections.push({ key: 'mix', content: <TokenMix figures={view.total} /> })
  sections.push({ key: 'plan', content: <PlanValue view={view} known={known} /> })
  sections.push({ key: 'chart', content: <Activity view={view} motion={motion} /> })
  sections.push({ key: 'breakdown', content: <Rise kind="pane" play={motion.pane}><div style={{ ...column, gap: 20, paddingBottom: 12 }}><Heading title="Breakdown" /><BreakdownHeader group={view.group} /></div></Rise> })
  const max = view.rows.reduce((n, r) => Math.max(n, processed(r.own.tokens)), 1)
  for (const r of view.rows) sections.push({ key: `row-${r.key}`, content: <Rise kind="pane" play={motion.pane}><BreakdownRow row={r} group={view.group} max={max} /></Rise> })
  sections.push({ key: 'note', content: <Note view={view} /> })
  return sections
}

// ---- headline ----

function Headline({ figures, salt }: { figures: UsageFigures; salt: number }) {
  const cost = costText(figures)
  const tokens = figures.tokens
  return (
    <div testId="usage-stats" style={{ ...row, width: '100%', alignItems: 'flex-start', gap: 24, paddingTop: 8 }}>
      <Stat salt={salt} label="API estimate" value={cost.text} muted={cost.missing} notes={['At API prices, not your bill', ...(cost.unpriced ? [cost.unpriced] : [])]} testId="usage-estimate" />
      <Stat salt={salt} label="Processed tokens" value={tokenCount(processed(tokens))} notes={[`${tokenCount(tokens.input)} input · ${tokenCount(tokens.output)} output`]} testId="usage-processed" />
      <Stat salt={salt} label="Turns" value={figures.turns.toLocaleString('en-US')} notes={figures.partialTurns ? [`${figures.partialTurns.toLocaleString('en-US')} partial`] : []} mark={figures.partialTurns > 0} testId="usage-turns" />
    </div>
  )
}

/** A headline number. A pointer change of range swaps the figure (`SwapOnChange`); a new `salt` (keyboard) shows it at once. */
function Stat({ label, value, notes, salt, muted, mark, testId }: { label: string; value: string; notes: string[]; salt: number; muted?: boolean; mark?: boolean; testId: string }) {
  const t = useTheme()
  return (
    <div testId={testId} style={{ ...column, flexBasis: 0, flexGrow: 1, gap: 8 }}>
      <Label color={t.textSecondary} size={12} lineHeight={18}>{label}</Label>
      <SwapOnChange key={salt} active={value} style={{ justifyContent: 'flex-start' }}><Label color={muted ? t.textSecondary : t.text} size={muted ? 24 : 34} lineHeight={40.8} weight={500}>{value}</Label></SwapOnChange>
      <div style={{ ...column, gap: 2 }}>
        {notes.map((note, i) => <div key={i} style={row}>{mark && i === 0 && <PartialMark />}<Label color={t.textSecondary} size={12} lineHeight={18}>{note}</Label></div>)}
      </div>
    </div>
  )
}

/** Processed tokens as one bar: cached input, uncached input, output. The cache savings close the line. */
function TokenMix({ figures }: { figures: UsageFigures }) {
  const t = useTheme()
  const tokens = figures.tokens
  const total = Math.max(1, processed(tokens))
  const parts = [
    { key: 'cached', label: 'Cached input', value: tokens.cacheRead, color: ink(t, t.contrast ? 0.4 : 0.24) },
    { key: 'uncached', label: 'Uncached input', value: uncachedInput(tokens), color: ink(t, t.contrast ? 0.68 : 0.52) },
    { key: 'output', label: 'Output', value: tokens.output, color: t.text },
  ]
  const savings = figures.cost.cacheSavings
  return (
    <div testId="usage-mix" style={{ ...column, gap: 12, paddingTop: 4, paddingBottom: 26, borderBottomWidth: 1, borderColor: t.border }}>
      <div role="img" aria-label={parts.map(p => `${p.label} ${tokenCount(p.value)}`).join(', ')} style={{ ...row, width: '100%', gap: 2, height: 8 }}>
        {parts.filter(p => p.value > 0).map(p => <div key={p.key} style={{ flexGrow: p.value / total, flexBasis: 0, minWidth: 3, height: 8, borderRadius: 2, backgroundColor: p.color }} />)}
      </div>
      <div style={{ ...row, justifyContent: 'space-between', flexWrap: 'wrap', rowGap: 6, columnGap: 20 }}>
        <div style={{ ...row, flexWrap: 'wrap', columnGap: 16, rowGap: 6 }}>
          {parts.map(p => <div key={p.key} style={{ ...row, gap: 6 }}><div style={{ width: 8, height: 8, borderRadius: 2, flexShrink: 0, backgroundColor: p.color }} /><Label color={t.textSecondary} size={12}>{p.label}</Label><Label color={t.text} size={12}>{tokenCount(p.value)}</Label></div>)}
        </div>
        {savings !== null && savings > 0 && <div testId="usage-cache-savings" style={{ ...row, gap: 6 }}><Label color={t.textSecondary} size={12}>Cache saved</Label><Label color={t.text} size={12} weight={500}>{dollars(savings)}</Label></div>}
      </div>
    </div>
  )
}

function Empty({ all, onShowAll }: { all: boolean; onShowAll: () => void }) {
  const t = useTheme()
  return (
    <div testId="usage-empty" style={{ ...column, gap: 16, paddingTop: 30, paddingBottom: 30, alignItems: 'flex-start' }}>
      <Label color={t.textSecondary} size={13} lineHeight={20.8}>Usage appears here once an agent finishes a turn.</Label>
      {!all && <Button onClick={onShowAll}>Show all time</Button>}
    </div>
  )
}

// ---- subscription value ----

/** The monthly plan price the person set for each agent, by agent kind, kept locally. */
function storedPlans(): Partial<Record<string, number>> {
  const stored = load('usage.plan-costs', {}) as unknown
  if (!stored || typeof stored !== 'object') return {}
  return Object.fromEntries(Object.entries(stored).filter((e): e is [string, number] => typeof e[1] === 'number' && Number.isFinite(e[1]) && e[1] > 0))
}
let setPlans = storedPlans()
const planListeners = new Set<(plans: Partial<Record<string, number>>) => void>()

/** Read the set plan prices again after something else changed them (the carry-over of the old single price). */
export function reloadStoredPlans() {
  setPlans = storedPlans()
  for (const listener of planListeners) listener(setPlans)
}

const agentName = (kind: string) => PROVIDER_NAMES[kind] ?? kind
const perMonth = (n: number) => `$${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}/mo`

/**
 * The estimate against the subscriptions' cost over the same days, each agent priced by its own plan: the plan Kybern
 * read from its accounts, or the monthly price the person set. One button shows the total; its menu edits an agent.
 */
function PlanValue({ view, known }: { view: UsageReportView; known: Partial<Record<ProviderKind, readonly KnownPlan[]>> }) {
  const t = useTheme()
  const [error, setError] = useState<string | null>(null)
  const [set, setSet] = useState(setPlans)
  useEffect(() => { planListeners.add(setSet); return () => { planListeners.delete(setSet) } }, [])
  const [editing, setEditing] = useState<ProviderKind | null>(null)
  const [draft, setDraft] = useState('')
  const plans = agentPlans(view.agents.map(a => a.provider), known, set)
  const total = plans.reduce((n, p) => n + (p.monthly ?? 0), 0)
  const value = planValue(view, plans)
  const span = view.period === '7' ? 'in the last 7 days' : view.period === '30' ? 'in the last 30 days' : 'since your first turn'
  const edit = (provider: ProviderKind) => { const p = plans.find(x => x.provider === provider); setDraft(p?.monthly ? String(p.monthly) : ''); setEditing(provider) }
  const save = () => {
    if (!editing) return
    const n = Number(draft)
    const next = { ...set }
    if (Number.isFinite(n) && n > 0) next[editing] = n
    else delete next[editing]
    try { savePreference('usage.plan-costs', next); setPlans = next; setSet(next); setEditing(null); setError(null) } catch { setError('Unable to save plan cost. Check your local preferences folder and try again.') }
  }
  const body = value
    ? `${dollars(value.spent)} of usage at API prices for ${dollars(value.planCost)} of subscription ${span}.${value.leftOut.length ? ' Agents without a plan aren’t counted.' : ''}${value.atLeast ? ' Some turns aren’t priced, so the real value is higher.' : ''}`
    : total ? 'None of this period’s turns from agents with a plan are priced yet.' : 'Add what your plans cost per month to see how much API-priced usage they cover.'
  const editingPlan = editing ? plans.find(p => p.provider === editing) : undefined
  return (
    <div testId="usage-plan" style={{ ...column, gap: 8, padding: 18, borderWidth: 1, borderColor: t.border, borderRadius: 12 }}>
      <div style={{ ...row, justifyContent: 'space-between' }}>
        <Label color={t.text} size={13} weight={600}>Subscription value</Label>
        {editing
          ? <div style={row}><TextField label={`${agentName(editing)} monthly plan cost`} testId="usage-plan-input" autoFocus value={draft} onChange={v => setDraft(v.replace(/[^0-9.]/g, ''))} onSubmit={save} onKeyDown={e => { if (e.key === 'escape') setEditing(null) }} placeholder={editingPlan?.source === 'account' && editingPlan.monthly ? String(editingPlan.monthly) : '20'} width={96} /><Button variant="primary" onClick={save}>Save</Button></div>
          : plans.length === 1
            ? <Button testId="usage-plan-edit" variant={total ? 'secondary' : 'primary'} onClick={() => edit(plans[0]!.provider)}>{total ? perMonth(total) : 'Set plan cost'}</Button>
            : <Menu testId="usage-plan-menu" align="end" trigger={() => <Button testId="usage-plan-edit" variant={total ? 'secondary' : 'primary'} chevron>{total ? perMonth(total) : 'Set plan cost'}</Button>}>
                {plans.map(p => <MenuItem key={p.provider} id={p.provider} testId={`usage-plan-${p.provider}`} iconNode={<ProviderMark kind={p.provider} size={14} />} label={agentName(p.provider)} {...(p.name ? { description: p.name } : {})} detail={p.monthly ? perMonth(p.monthly) : 'Not set'} onSelect={() => edit(p.provider)} />)}
              </Menu>}
      </div>
      {error && <Label color={t.red} size={12}>{error}</Label>}
      {value && <Label color={t.text} size={42} weight={600}>{multipleText(value.multiple)}</Label>}
      <Label color={t.textSecondary} size={12} lineHeight={19} style={{ maxWidth: 520 }}>{body}</Label>
    </div>
  )
}

// ---- activity ----

const CHART = 118

function Activity({ view, motion }: { view: UsageReportView; motion: ReportMotion }) {
  const t = useTheme()
  const [active, setActive] = useState<string | null>(null)
  const { bars, unit } = chartBars(view)
  const max = Math.max(1, ...bars.map(b => b.tokens))
  const title = unit === 'day' ? 'Daily activity' : unit === 'week' ? 'Weekly activity' : 'Monthly activity'
  const range = view.period === '7' ? 'Last 7 days' : view.period === '30' ? 'Last 30 days' : `Since ${new Date(`${view.start}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })}`
  return (
    <div style={{ ...column, gap: 10 }}>
      <Heading title={title} detail={active ?? `${range} · UTC`} />
      <div testId="usage-chart" style={{ ...row, alignItems: 'flex-end', gap: bars.length > 40 ? 3 : 5, height: 126, marginTop: 10, paddingTop: 8, borderBottomWidth: 1, borderColor: t.border }}>
        {bars.map((bar, i) => (
          <div key={bar.key} style={{ flexGrow: 1, flexBasis: 0, minWidth: 0 }}>
            <Tip label={`${bar.label}: ${bar.tokens.toLocaleString('en-US')} tokens`}>
              <div tabIndex={0} testId={`usage-bar-${i}`} onMouseEnter={() => setActive(`${bar.label} · ${tokenCount(bar.tokens)} tokens`)} onMouseLeave={() => setActive(null)} style={{ ...column, justifyContent: 'flex-end', height: CHART, width: '100%' }}>
                <Bar height={Math.max(2, bar.tokens / max * CHART)} faint={!bar.tokens} grow={motion.grow} instant={motion.instant} index={i} color={t.text} />
              </div>
            </Tip>
          </div>
        ))}
      </div>
      <div style={{ ...row, justifyContent: 'space-between' }}>{axisLabels(bars, unit).map((label, i) => <Label key={i} color={t.textSecondary} size={11}>{label}</Label>)}</div>
    </div>
  )
}

/**
 * One bar of the chart: a full-height block under an `overflow: hidden` track, raised to its height by a paint-only
 * translation, so the bars never re-lay out the page per frame. On the first load by pointer the bars grow in from
 * empty, the first five 25 ms apart; later changes retarget in place.
 */
function Bar({ height, faint, grow: growProp, instant, index, color }: { height: number; faint: boolean; grow: boolean; instant: boolean; index: number; color: string }) {
  const [grow] = useState(growProp && !REDUCED_MOTION)
  const opacity = faint ? .12 : .65
  const box = { width: '100%', borderTopLeftRadius: 3, borderTopRightRadius: 3, backgroundColor: color, hover: { opacity: 1 } } as const
  if (!PATCHED_NATIVE) return <div style={{ ...box, height, opacity }} />
  return (
    <div style={{ display: 'flex', flexDirection: 'column', width: '100%', height: CHART, overflow: 'hidden' }}>
      <div
        paintTransform={{
          initial: grow ? { translateY: CHART - 2, opacity: 0 } : false,
          animate: { translateY: CHART - height, opacity: 1 },
          transition: { duration: REDUCED_MOTION || instant ? 0 : DURATION.slow, delay: grow ? Math.min(index, 4) * 0.025 : 0, ease: [...EASE.out] },
        }}
        style={{ ...box, height: CHART, flexShrink: 0, opacity }}
      />
    </div>
  )
}

// ---- breakdown ----

const GROUP_NAME: Record<UsageGroup, string> = { provider: 'Agent', model: 'Model', day: 'Day (UTC)', thread: 'Thread' }
const NAME = '46%'
const NUMBER = '18%'

function BreakdownHeader({ group }: { group: UsageGroup }) {
  const t = useTheme()
  return <div style={{ ...row, width: '100%', gap: 0 }}>{[GROUP_NAME[group], 'Turns', 'Tokens', 'Estimate'].map((s, i) => <Label key={s} color={t.textSecondary} size={11} style={{ width: i === 0 ? NAME : NUMBER, textAlign: i ? 'right' : 'left' }}>{s}</Label>)}</div>
}

function BreakdownRow({ row: r, group, max }: { row: UsageRowView; group: UsageGroup; max: number }) {
  const t = useTheme()
  const cost = costText(r.own)
  const partial = partialText(r.own)
  const all = r.withSubagents
  const allCost = all ? costText(all.figures) : null
  const label = group === 'day' ? new Date(`${r.label}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : r.label
  return (
    <div testId={`usage-row-${r.key}`} style={{ ...row, width: '100%', gap: 0, alignItems: 'flex-start', paddingTop: 16, paddingBottom: 16, borderTopWidth: 1, borderColor: t.border }}>
      <div style={{ ...column, width: NAME, gap: 10, paddingRight: 16 }}>
        <div style={row}>{r.provider && group !== 'day' && <ProviderMark kind={r.provider} size={14} />}<Label color={t.text} size={13} truncate>{label}</Label></div>
        <div style={{ height: 3, maxWidth: 240, backgroundColor: t.buttonSecondary, borderRadius: 2 }}><div style={{ width: `${processed(r.own.tokens) / max * 100}%`, height: 3, backgroundColor: ink(t, .5), borderRadius: 2 }} /></div>
        {all && allCost && <div testId={`usage-row-${r.key}-subagents`} style={row}><Label color={t.textSecondary} size={12} lineHeight={17}>{`With ${all.subagents === 1 ? 'its subagent' : `its ${all.subagents} subagents`}: ${tokenCount(processed(all.figures.tokens))} tokens · ${allCost.text}`}</Label></div>}
      </div>
      <div style={{ ...row, width: NUMBER, justifyContent: 'flex-end', gap: 6 }}>
        {partial && <Tip label={partial}><div testId={`usage-row-${r.key}-partial`} style={{ display: 'flex', padding: 3 }}><PartialMark /></div></Tip>}
        <Label color={t.text} size={13}>{r.own.turns.toLocaleString('en-US')}</Label>
      </div>
      <Label color={t.text} size={13} style={{ width: NUMBER, textAlign: 'right' }}>{tokenCount(processed(r.own.tokens))}</Label>
      <div style={{ ...column, width: NUMBER, alignItems: 'flex-end', gap: 4 }}>
        <Label color={cost.missing ? t.textSecondary : t.text} size={13}>{cost.text}</Label>
        {cost.unpriced && <Label color={t.textSecondary} size={11}>{cost.unpriced}</Label>}
      </div>
    </div>
  )
}

/** A turn whose counts are incomplete: a small open ring, explained by its tip and the note. */
function PartialMark() {
  const t = useTheme()
  return <div style={{ width: 7, height: 7, borderRadius: 4, borderWidth: 1.5, borderColor: t.textSecondary, flexShrink: 0 }} />
}

function Note({ view }: { view: UsageReportView }) {
  const t = useTheme()
  const figures = view.total
  const perModel = modelTurnsText(view)
  const unreadable = unreadableText(view.unreadableTurns)
  return (
    <div style={{ ...column, gap: 10 }}>
      <Label color={t.textSecondary} size={12} lineHeight={19}>{noteText(figures.cost, PROVIDER_NAMES)}</Label>
      {perModel && <Label color={t.textSecondary} size={12} lineHeight={19}>{perModel}</Label>}
      {unreadable && <Label color={t.textSecondary} size={12} lineHeight={19}>{unreadable}</Label>}
      {figures.partialTurns > 0 && <div style={{ ...row, gap: 8 }}><PartialMark /><Label color={t.textSecondary} size={12} lineHeight={19}>Partial: the turn failed or was recorded before full token counts, so its numbers may be low.</Label></div>}
    </div>
  )
}

function Heading({ title, detail }: { title: string; detail?: string }) {
  const t = useTheme()
  return <div style={{ ...row, justifyContent: 'space-between' }}><Label color={t.text} size={14} weight={600}>{title}</Label>{detail && <Label color={t.textSecondary} size={12}>{detail}</Label>}</div>
}
