// What the sandboxes of every machine cost this month, on top of the Sandboxes page: the amount, and under it a line that adds the
// days up to it. The daemon estimates it; the words are `packages/kybern-client/src/sandboxCost.ts`. The curve is the one that
// `Chart` draws, without its readout and scale.
import { memo, useMemo, useState } from 'react'
import { personTimeZone, SANDBOX_COST_NOTE, sandboxMoney, sandboxSpendFigure } from '../../../../packages/kybern-client/src/sandboxCost.ts'
import { sandboxAddedUp, sandboxAwake, sandboxDayLabel, sandboxMonth, sandboxShort, type SandboxDay } from '../../../../packages/kybern-client/src/sandboxList.ts'
import type { SandboxesCostResult } from '../../../../packages/kybern-client/src/types.ts'
import { useControls } from '../kit/controls.ts'
import { Tip } from '../nav/overlay.tsx'
import { FADE, LINE, useChartHover } from '../ui/render/chart.tsx'
import { Figures } from '../ui/render/figures.tsx'
import { areaPath, smoothPath, svgDoc } from '../ui/render/geometry.ts'
import { ink, Label, useTheme } from '../ui.tsx'

const HEIGHT = 120
const DOT = 8
/** The stroke may reach past the plot: its picture is a little larger. */
const OVER = 4
const NOTE = `An estimate. ${SANDBOX_COST_NOTE}`

const awake = (seconds: number) => `${sandboxAwake(seconds)} awake`
const spoken = ({ date, cost }: SandboxDay) => [sandboxDayLabel(date), ...(cost?.running_seconds ? [sandboxSpendFigure(cost), awake(cost.running_seconds)] : ['nothing ran'])].join(', ')

export function SandboxMonth({ cost }: { cost: SandboxesCostResult }) {
  const t = useTheme()
  const { total, limit } = cost
  const zone = personTimeZone() ?? 'UTC'
  const days = useMemo(() => (cost.days ? sandboxMonth(cost.days, new Date(cost.until), zone) : []), [cost, zone])
  // The day that is pointed at, or chosen with the arrows.
  const [day, setDay] = useState<number | null>(null)
  const one = day === null ? undefined : days[day]
  const amount = sandboxShort(one ? (one.cost ? sandboxSpendFigure(one.cost) : sandboxMoney({ micros: 0, currency: total.amounts[0]?.currency })) : sandboxSpendFigure(total))
  const of = limit ? `of ${sandboxMoney(limit.limit, true)}` : null
  const time = one ? [sandboxDayLabel(one.date), one.cost?.running_seconds ? awake(one.cost.running_seconds) : null].filter(Boolean).join(' · ') : awake(total.running_seconds)
  return <div testId="sandbox-month" style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 4 }}>
      <Tip label={NOTE} side="bottom">
        <div testId="sandbox-month-total" tabIndex={0} role="text" aria-label={`${sandboxSpendFigure(total)}${of ? ` ${of}` : ''} this month, ${awake(total.running_seconds)}. ${NOTE}`} style={{ display: 'flex', alignItems: 'baseline', gap: 8, height: 40, borderRadius: 6, focusVisible: { outlineWidth: 2, outlineColor: t.v('--ring'), outlineOffset: 2 } }}>
          {/* Even cells keep the digits still from day to day. At rest they only leave gaps beside a 1. */}
          {one ? <Figures text={amount} color={t.text} size={32} lineHeight={40} weight={600} /> : <Label color={t.text} size={32} lineHeight={40} weight={600} style={{ whiteSpace: 'nowrap' }}>{amount}</Label>}
          {/* The limit is the month's, not a day's. */}
          {of && !one && <Label color={t.textSecondary} size={14} lineHeight={20}>{of}</Label>}
        </div>
      </Tip>
      <div testId="sandbox-month-detail" style={{ display: 'flex', height: 18 }}><Label color={t.textSecondary} size={13} lineHeight={18} style={{ whiteSpace: 'nowrap' }}>{time}</Label></div>
    </div>
    {days.length > 0 && <Plot days={days} day={day} onDay={setDay} />}
  </div>
}

/** One stop for the keyboard: the arrows go from day to day. */
function Plot({ days, day, onDay }: { days: readonly SandboxDay[]; day: number | null; onDay: (day: number | null) => void }) {
  const t = useTheme()
  const c = useControls()
  const [width, measure] = useState(0)
  const hover = useChartHover()
  const sums = useMemo(() => sandboxAddedUp(days), [days])
  const last = sums.length - 1
  // A day's point is where it ends, so the month starts at nothing on the left edge and is whole on the right one.
  const xOf = (index: number) => ((index + 1) / days.length) * width
  const yOf = (index: number) => (1 - sums[index]!) * (HEIGHT - 2)
  const at = day ?? last
  const show = (index: number | null) => { if (index !== day) onDay(index) }
  const go = (index: number) => show(Math.min(last, Math.max(0, index)))
  const follow = (x: number | undefined) => {
    const box = hover.bounds()
    if (box && x !== undefined && width) go(Math.round(((x - box.x) / width) * days.length) - 1)
  }
  const x = xOf(at), y = yOf(at)
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
    <div
      ref={hover.ref} testId="sandbox-month-days" role="slider" tabIndex={0} aria-label="Cost per day" aria-valuemin={1} aria-valuemax={last + 1} aria-valuenow={at + 1} aria-valuetext={spoken(days[at]!)}
      onLayout={(box) => { if (box.width && Math.abs(box.width - width) >= 0.5) measure(box.width) }}
      onMouseMove={(e: { x?: number }) => follow(e.x)} onMouseLeave={() => { hover.leave(); show(null) }} onFocus={() => { if (day === null) go(last) }} onBlur={() => show(null)}
      onKeyDown={(e) => {
        if (e.key === 'left' || e.key === 'down') go(at - 1)
        else if (e.key === 'right' || e.key === 'up') go(at + 1)
        else if (e.key === 'home') go(0)
        else if (e.key === 'end') go(last)
      }}
      style={{ position: 'relative', height: HEIGHT, borderRadius: 4, focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 4 } }}
    >
      <div style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 1, backgroundColor: t.border, pointerEvents: 'none' }} />
      {width > 0 && <>
        {day !== null && <div style={{ position: 'absolute', left: Math.round(x), top: 0, width: 1, height: HEIGHT - 1, backgroundColor: ink(t, 0.16), pointerEvents: 'none' }} />}
        <Line sums={sums} days={days.length} width={Math.round(width)} />
        <div style={{ position: 'absolute', left: x - DOT / 2 - 2, top: y - DOT / 2 - 2, width: DOT + 4, height: DOT + 4, borderRadius: DOT / 2 + 2, borderWidth: 2, borderColor: t.surface, backgroundColor: c.accent, pointerEvents: 'none' }} />
      </>}
    </div>
    <div style={{ display: 'flex', justifyContent: 'space-between' }}>{[days[0]!, days.at(-1)!].map(({ date }) => <Label key={date} color={t.textSecondary} size={11} lineHeight={14}>{sandboxDayLabel(date)}</Label>)}</div>
  </div>
}

/** Drawn once: pointing at a day doesn't draw it again. */
const Line = memo(function Line({ sums, days, width }: { sums: readonly number[]; days: number; width: number }) {
  const t = useTheme()
  const c = useControls()
  const [line, fade] = useMemo(() => {
    const floor = HEIGHT - 1 + OVER
    const points = [{ x: OVER, y: floor - 1 }, ...sums.map((sum, i) => ({ x: OVER + ((i + 1) / days) * width, y: OVER + (1 - sum) * (HEIGHT - 2) }))]
    const doc = (body: string) => svgDoc(width + OVER * 2, HEIGHT + OVER * 2, body)
    return [doc(`<path d="${smoothPath(points)}" ${LINE}/>`), doc(`${FADE}<path d="${areaPath(points, floor, true)}" fill="url(#f)"/>`)]
  }, [sums, days, width])
  const box = { position: 'absolute', left: -OVER, top: -OVER, width: width + OVER * 2, height: HEIGHT + OVER * 2, pointerEvents: 'none', color: c.accent } as const
  return <>
    <svg source={fade} style={{ ...box, opacity: t.variant === 'dark' ? 0.12 : 0.08 }} />
    <svg source={line} style={box} />
  </>
})
