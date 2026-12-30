// What the sandboxes of every machine cost this month, on top of the Sandboxes page: the amount, how long they were awake and a
// bar for each day. The daemon estimates it; the words are `packages/kybern-client/src/sandboxCost.ts`. The bars are the Usage
// page's, without its entrance: this page is opened many times a day.
import { useMemo, useState } from 'react'
import { personTimeZone, SANDBOX_COST_NOTE, sandboxMoney, sandboxSentence, sandboxSpendFigure, sandboxSpendText } from '../../../../packages/kybern-client/src/sandboxCost.ts'
import { sandboxAwake, sandboxDayHeights, sandboxDayLabel, sandboxMonth, type SandboxDay } from '../../../../packages/kybern-client/src/sandboxList.ts'
import type { SandboxesCostResult } from '../../../../packages/kybern-client/src/types.ts'
import { Tabular } from '../kit/Tabular.tsx'
import { Tip } from '../nav/overlay.tsx'
import { Label, useTheme } from '../ui.tsx'

const CHART = 72

const dayText = ({ date, cost }: SandboxDay) => [sandboxDayLabel(date), ...(cost?.running_seconds ? [sandboxSpendFigure(cost), `${sandboxAwake(cost.running_seconds)} awake`] : ['nothing ran'])].join(' · ')

export function SandboxMonth({ cost }: { cost: SandboxesCostResult }) {
  const t = useTheme()
  const { total, services, limit } = cost
  const zone = personTimeZone() ?? 'UTC'
  const days = useMemo(() => (cost.days ? sandboxMonth(cost.days, new Date(cost.until), zone) : []), [cost, zone])
  const [day, setDay] = useState<string | null>(null)
  const shown = days.find((one) => one.date === day)
  const amount = sandboxSpendText(total)
  return <div testId="sandbox-month" style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', columnGap: 16 }}>
        <Tip label={SANDBOX_COST_NOTE} side="bottom">
          <div testId="sandbox-month-total" tabIndex={0} role="text" aria-label={`${amount ? sandboxSentence(amount) : 'Price unknown'}${limit ? ` of ${sandboxMoney(limit.limit, true)}` : ''} this month. ${SANDBOX_COST_NOTE}`} style={{ display: 'flex', alignItems: 'flex-end', gap: 8, borderRadius: 6, focusVisible: { outlineWidth: 2, outlineColor: t.v('--ring'), outlineOffset: 2 } }}>
            <Label color={t.text} size={28} lineHeight={34} weight={600}>{amount ? sandboxSentence(amount) : 'Price unknown'}</Label>
            <Label color={t.textSecondary} size={14} lineHeight={26}>{`${limit ? `of ${sandboxMoney(limit.limit, true)} ` : ''}this month`}</Label>
          </div>
        </Tip>
        <div testId="sandbox-month-detail" style={{ display: 'flex', flexGrow: 1, justifyContent: 'flex-end', height: 26 }}>
          <Tabular color={t.textSecondary} size={14} lineHeight={26}>{shown ? dayText(shown) : `${sandboxAwake(total.running_seconds)} awake`}</Tabular>
        </div>
      </div>
      {services.length > 1 && <div testId="sandbox-month-services" style={{ display: 'flex' }}><Label color={t.textSecondary} size={13} lineHeight={18}>{services.map((service) => `${service.service_name} ${sandboxSpendFigure(service.cost)}`).join(' · ')}</Label></div>}
    </div>
    {days.length > 0 && <Days days={days} shown={day} onShow={setDay} />}
  </div>
}

/** One stop for the keyboard: the arrows go from day to day. */
function Days({ days, shown, onShow }: { days: readonly SandboxDay[]; shown: string | null; onShow: (day: string | null) => void }) {
  const t = useTheme()
  const heights = useMemo(() => sandboxDayHeights(days), [days])
  const last = days.filter((day) => !day.ahead).length - 1
  const at = days.findIndex((day) => day.date === shown)
  const go = (index: number) => onShow(days[Math.min(last, Math.max(0, index))]!.date)
  const now = days[at < 0 ? last : at]!
  return <div
    testId="sandbox-month-days" role="slider" tabIndex={0} aria-label="Cost per day" aria-valuemin={1} aria-valuemax={last + 1} aria-valuenow={(at < 0 ? last : at) + 1} aria-valuetext={dayText(now)}
    onFocus={() => { if (at < 0) go(last) }} onBlur={() => onShow(null)} onMouseLeave={() => onShow(null)}
    onKeyDown={(e) => {
      const from = at < 0 ? last : at
      if (e.key === 'left' || e.key === 'down') go(from - 1)
      else if (e.key === 'right' || e.key === 'up') go(from + 1)
      else if (e.key === 'home') go(0)
      else if (e.key === 'end') go(last)
    }}
    style={{ display: 'flex', flexDirection: 'column', borderBottomWidth: 1, borderColor: t.border, borderRadius: 4, focusVisible: { outlineWidth: 2, outlineColor: t.v('--ring'), outlineOffset: 4 } }}
  >
    {/* The gaps belong to the days, so that the pointer is always over one of them; the outer halves lie outside the column. */}
    <div style={{ display: 'flex', height: CHART, marginLeft: -2, marginRight: -2 }}>{days.map((day, i) => <div key={day.date} testId={`sandbox-day-${i + 1}`} onMouseEnter={day.ahead ? undefined : () => onShow(day.date)} style={{ display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', flexGrow: 1, flexBasis: 0, minWidth: 0, height: CHART, paddingLeft: 2, paddingRight: 2 }}>
      {heights[i]! > 0 && <div style={{ height: Math.max(2, Math.round(heights[i]! * CHART)), borderTopLeftRadius: 3, borderTopRightRadius: 3, backgroundColor: t.text, opacity: day.date === shown ? 1 : 0.65 }} />}
    </div>)}</div>
  </div>
}
