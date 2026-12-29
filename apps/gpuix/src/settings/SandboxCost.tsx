// Settings → Sandboxes, what they cost this month and the limit on it. Every amount is the daemon's estimate; the words and sums
// are `packages/kybern-client/src/sandboxCost.ts`. What the agents themselves cost is on the Usage page: another bill, so the two
// are never added up.
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  parseSandboxMoney, personTimeZone, SANDBOX_COST_NOTE, sandboxCostByProject, sandboxCurrencySign, sandboxLimitNote, sandboxMoneyInput, sandboxMonthlyLimit, sandboxSentence, sandboxSpendFigure, sandboxSpendText,
  type SandboxCostLine,
} from '../../../../packages/kybern-client/src/sandboxCost.ts'
import type { SandboxBoxCost, SandboxesCostResult, SandboxSpend } from '../../../../packages/kybern-client/src/types.ts'
import { TextField } from '../kit/Field.tsx'
import { Tabular } from '../kit/Tabular.tsx'
import { Chevron } from '../motion/Chevron.tsx'
import { Collapse } from '../motion/kit.tsx'
import { N } from '../nav/glyphs.ts'
import { failure, ProblemLine, type Failure } from '../problems/Line.tsx'
import { ServiceTile } from '../sandboxes/ServiceTile.tsx'
import { useSandboxes } from '../sandboxes/store.ts'
import { getClient, useApp } from '../state.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { Row, Section } from './controls.tsx'
import { latestSettings, updateSettings, useSettings } from './store.ts'

/** What runs now costs more every minute; nobody watches it by the second. */
const AGAIN_MS = 60_000
/** The chevron and the gap before it, so that amounts inside an open row line up with the row's own. */
const CHEVRON = 14
const CHEVRON_GAP = 10

function useCost(limit: string) {
  const [cost, setCost] = useState<SandboxesCostResult | null>(null)
  const [problem, setProblem] = useState<Failure | null>(null)
  const load = useRef(() => {})
  useEffect(() => {
    let current = true
    load.current = () => {
      const client = getClient()
      if (!client) return
      client.call('sandboxes.cost', { time_zone: personTimeZone() }).then(
        (next) => { if (current) { setCost(next); setProblem(null) } },
        // An amount that is a minute old is still the better answer.
        (error) => { if (current) setProblem(failure('read what sandboxes cost', error)) },
      )
    }
    load.current()
    const timer = setInterval(() => load.current(), AGAIN_MS)
    return () => { current = false; clearInterval(timer) }
  }, [limit])
  return { cost, problem, again: () => load.current() }
}

export function SandboxCost() {
  const { settings } = useSettings()
  const connected = useSandboxes((s) => s.services.some((service) => service.connected))
  const limit = settings?.sandboxes?.monthly_limit
  const { cost, problem, again } = useCost(`${limit?.micros ?? 0}`)
  const threads = useApp((s) => s.threads)
  const listed = useMemo(() => new Map(threads.map((thread) => [thread.id, thread])), [threads])
  // Its name is free for another one once it is deleted, so one that is gone goes by what was done in it.
  const nameOf = (box: SandboxBoxCost) => {
    const inIt = box.threads.flatMap((id) => listed.get(id) ?? [])
    return inIt.find((thread) => thread.sandbox?.box_id === box.box_id)?.sandbox?.name || inIt.map((thread) => thread.title).find(Boolean)
  }
  // Nothing connected and nothing ever spent: there is no month to show.
  if (!settings || (!connected && !cost?.sandboxes.length)) return null
  const services = cost?.services ?? []
  return <Section id="sandbox-cost" title="This month">
    {cost ? <Total key="total" spend={cost.total} /> : problem && <div key="problem" style={{ padding: 12 }}><ProblemLine error={problem.error} action={problem.action} retry={again} testId="sandbox-cost-problem" /></div>}
    {/* One service is the whole amount above, so its projects follow directly. */}
    {cost && (services.length > 1
      ? services.map((service) => <CostRow key={service.service} id={service.service} label={service.service_name} service={service.service} spend={service.cost} groups={sandboxCostByProject(cost, service.service, nameOf)} />)
      : services.flatMap((service) => sandboxCostByProject(cost, service.service, nameOf)).map((project) => <CostRow key={project.key} id={project.key} label={project.label} spend={project.cost} lines={project.sandboxes} />))}
    <Row key="limit" testId="sandbox-monthly-limit" title="Monthly limit" description={sandboxLimitNote(limit ? cost?.limit : null)}>
      <LimitField micros={limit?.micros ?? 0} currency={limit?.currency ?? 'USD'} />
    </Row>
  </Section>
}

function Total({ spend }: { spend: SandboxSpend }) {
  const t = useTheme()
  const text = sandboxSpendText(spend)
  return <div testId="sandbox-cost-total" style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingLeft: 18, paddingRight: 18, paddingTop: 16, paddingBottom: 16 }}>
    <Label color={t.text} size={text ? 22 : 14} lineHeight={text ? 28 : 21} weight={text ? 600 : 500}>{text ? sandboxSentence(text) : spend.running_seconds > 0 ? 'Price unknown' : 'Nothing yet'}</Label>
    {spend.running_seconds > 0 && <Label color={t.textSecondary} size={14} lineHeight={21.7}>{SANDBOX_COST_NOTE}</Label>}
  </div>
}

type Groups = ReturnType<typeof sandboxCostByProject>

/** A service or a project with its amount; opened, what is in it. */
function CostRow({ id, label, service, spend, groups, lines }: { id: string; label: string; service?: string; spend: SandboxSpend; groups?: Groups; lines?: readonly SandboxCostLine[] }) {
  const t = useTheme()
  const [open, setOpen] = useState(false)
  const toggle = () => setOpen(!open)
  const amount = sandboxSpendFigure(spend)
  const inset = service ? 32 + 12 : 0
  return <div style={{ display: 'flex', flexDirection: 'column' }}>
    <div testId={`sandbox-cost-${id}`} role="button" tabIndex={0} aria-expanded={open} aria-label={`${label}, ${amount}`} onClick={toggle} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') toggle() }}
      style={{ display: 'flex', alignItems: 'center', gap: 12, minHeight: service ? 60 : 48, paddingLeft: 18, paddingRight: 18, cursor: 'pointer', hover: { backgroundColor: ink(t, 0.025) }, focusVisible: { outlineWidth: 2, outlineColor: t.v('--ring'), outlineOffset: -2 } }}>
      {service && <ServiceTile service={service} size={32} />}
      <Label color={t.text} size={14} lineHeight={21} weight={500} truncate style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }}>{label}</Label>
      <div style={{ display: 'flex', alignItems: 'center', gap: CHEVRON_GAP, flexShrink: 0 }}>
        <Amount text={amount} strong />
        <Chevron open={open} source={N.chevronDown} turn={180} size={CHEVRON} color={t.textSecondary} />
      </div>
    </div>
    <Collapse open={open}>
      <div testId={`sandbox-cost-${id}-open`} style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingLeft: 18 + inset, paddingRight: 18 + CHEVRON + CHEVRON_GAP, paddingTop: 2, paddingBottom: 16 }}>
        {groups?.map((project) => <div key={project.key} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          {/* The only project cost what the row above says. */}
          <Line label={project.label} cost={groups.length > 1 ? project.cost : undefined} strong />
          {project.sandboxes.map((box) => <Line key={box.key} label={box.label} cost={box.cost} />)}
        </div>)}
        {lines && <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>{lines.map((box) => <Line key={box.key} label={box.label} cost={box.cost} />)}</div>}
      </div>
    </Collapse>
  </div>
}

function Line({ label, cost, strong = false }: { label: string; cost?: SandboxSpend; strong?: boolean }) {
  const t = useTheme()
  return <div style={{ display: 'flex', alignItems: 'center', gap: 16, minWidth: 0 }}>
    <Label color={strong ? t.text : t.textSecondary} size={13} lineHeight={20} weight={strong ? 500 : 400} truncate style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }}>{label}</Label>
    {cost && <Amount text={sandboxSpendFigure(cost)} quiet={!strong} />}
  </div>
}

function Amount({ text, strong = false, quiet = false }: { text: string; strong?: boolean; quiet?: boolean }) {
  const t = useTheme()
  return <Tabular color={quiet ? t.textSecondary : t.text} size={strong ? 14 : 13} lineHeight={strong ? 21 : 20}>{text}</Tabular>
}

/** Empty is off. Only an amount can be typed. */
function LimitField({ micros, currency }: { micros: number; currency: string }) {
  const t = useTheme()
  const shown = micros > 0 ? sandboxMoneyInput(micros) : ''
  const [draft, setDraft] = useState(shown)
  const [adopted, setAdopted] = useState(micros)
  if (micros !== adopted) { setAdopted(micros); setDraft(shown) }
  const commit = () => {
    const off = /^\D*0*$/.test(draft.trim())
    const next = off ? 0 : parseSandboxMoney(draft)
    if (next === null) return setDraft(shown)
    setDraft(next ? sandboxMoneyInput(next) : '')
    if (next === micros) return
    const current = latestSettings()?.sandboxes
    void updateSettings({ sandboxes: { ...current, monthly_limit: sandboxMonthlyLimit(next, current?.monthly_limit) } })
  }
  return <TextField
    testId="sandbox-monthly-limit-field" label="Monthly limit" placeholder="Off" width={96} value={draft} onChange={(text) => setDraft(text.replace(/[^\d.,]/g, ''))}
    leading={draft ? <Label color={t.textSecondary} size={13} lineHeight={18} style={{ pointerEvents: 'none', marginRight: -4 }}>{sandboxCurrencySign(currency)}</Label> : undefined}
    onBlur={commit} onSubmit={commit}
    onKeyDown={(e) => { if (e.key === 'escape') setDraft(shown) }}
  />
}
