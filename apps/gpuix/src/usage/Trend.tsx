// The activity chart: tokens over time as one smooth line over a soft fill, with two quiet lines that give it a scale. Pointing at it,
// or the arrow keys once it has focus, walks from point to point; the heading names the one it stands on.
import { memo, useMemo, useState } from 'react'
import { useControls } from '../kit/controls.ts'
import { FADE, LINE, useChartHover } from '../ui/render/chart.tsx'
import { areaPath, smoothPath, svgDoc } from '../ui/render/geometry.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { tokenCount, type ChartBar } from './report.ts'

const HEIGHT = 148
const DOT = 8
/** The stroke may reach past the plot: its picture is a little larger. */
const OVER = 4
/** Room for the scale's labels, right of the plot. */
const SCALE = 44

/** The least round number the whole series fits under: 1, 2, 2.5 or 5 times a power of ten. */
export function ceiling(max: number): number {
  if (max <= 0) return 1
  const power = 10 ** Math.floor(Math.log10(max))
  return power * ([1, 2, 2.5, 5].find((step) => max <= step * power) ?? 10)
}

export function Trend({ points, active, onActive, label }: { points: readonly ChartBar[]; active: number | null; onActive: (index: number | null) => void; label: string }) {
  const t = useTheme()
  const c = useControls()
  const [width, measure] = useState(0)
  const hover = useChartHover()
  const top = ceiling(Math.max(0, ...points.map((p) => p.tokens)))
  const last = points.length - 1
  const xOf = (index: number) => (last > 0 ? (index / last) * width : width / 2)
  const yOf = (index: number) => (1 - points[index]!.tokens / top) * (HEIGHT - 1)
  const show = (index: number | null) => { if (index !== active) onActive(index) }
  const go = (index: number) => show(Math.min(last, Math.max(0, index)))
  const follow = (x: number | undefined) => {
    const box = hover.bounds()
    if (box && x !== undefined && width) go(Math.round(((x - box.x) / width) * last))
  }
  const at = active === null ? last : Math.min(last, active)
  const spoken = `${points[at]!.label}, ${points[at]!.tokens.toLocaleString('en-US')} tokens`
  return (
    <div style={{ display: 'flex', width: '100%' }}>
      <div
        ref={hover.ref} testId="usage-chart" role="slider" tabIndex={0} aria-label={label} aria-valuemin={1} aria-valuemax={last + 1} aria-valuenow={at + 1} aria-valuetext={spoken}
        onLayout={(box) => { if (box.width && Math.abs(box.width - width) >= 0.5) measure(box.width) }}
        onMouseMove={(e: { x?: number }) => follow(e.x)} onMouseLeave={() => { hover.leave(); show(null) }} onFocus={() => { if (active === null) go(last) }} onBlur={() => show(null)}
        onKeyDown={(e) => {
          if (e.key === 'left' || e.key === 'down') go(at - 1)
          else if (e.key === 'right' || e.key === 'up') go(at + 1)
          else if (e.key === 'home') go(0)
          else if (e.key === 'end') go(last)
        }}
        style={{ position: 'relative', flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0, height: HEIGHT, borderRadius: 4, focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 4 } }}
      >
        {[0, 0.5, 1].map((share) => <div key={share} style={{ position: 'absolute', left: 0, right: 0, top: share * (HEIGHT - 1), height: 1, backgroundColor: share === 1 ? t.border : ink(t, 0.05), pointerEvents: 'none' }} />)}
        {width > 0 && <>
          <Curve shares={points.map((p) => p.tokens / top).join()} width={Math.round(width)} />
          {active !== null && <>
            <div style={{ position: 'absolute', left: Math.round(xOf(at)), top: 0, width: 1, height: HEIGHT - 1, backgroundColor: ink(t, 0.16), pointerEvents: 'none' }} />
            <div testId="usage-chart-dot" style={{ position: 'absolute', left: xOf(at) - DOT / 2 - 2, top: yOf(at) - DOT / 2 - 2, width: DOT + 4, height: DOT + 4, borderRadius: DOT / 2 + 2, borderWidth: 2, borderColor: t.surface, backgroundColor: t.text, pointerEvents: 'none' }} />
          </>}
        </>}
      </div>
      <div style={{ position: 'relative', width: SCALE, flexShrink: 0, pointerEvents: 'none' }}>
        {[1, 0.5].map((share) => <div key={share} style={{ position: 'absolute', right: 0, top: (1 - share) * (HEIGHT - 1) - 7 }}><Label color={t.textTertiary} size={11} lineHeight={14} style={{ fontVariantNumeric: 'tabular-nums' } as never}>{tokenCount(top * share)}</Label></div>)}
      </div>
    </div>
  )
}

/** Drawn once: pointing at a day doesn't draw it again. `shares`: each point's height, 0 to 1, joined by commas. */
const Curve = memo(function Curve({ shares, width }: { shares: string; width: number }) {
  const t = useTheme()
  const [line, fade] = useMemo(() => {
    const values = shares.split(',').map(Number)
    const at = (i: number) => (values.length > 1 ? (i / (values.length - 1)) * width : width / 2)
    const points = values.map((share, i) => ({ x: OVER + at(i), y: OVER + (1 - share) * (HEIGHT - 1) }))
    const doc = (body: string) => svgDoc(width + OVER * 2, HEIGHT + OVER * 2, body)
    return [doc(`<path d="${smoothPath(points)}" ${LINE}/>`), doc(`${FADE}<path d="${areaPath(points, HEIGHT - 1 + OVER, true)}" fill="url(#f)"/>`)]
  }, [shares, width])
  const box = { position: 'absolute', left: -OVER, top: -OVER, width: width + OVER * 2, height: HEIGHT + OVER * 2, pointerEvents: 'none', color: t.text } as const
  return <>
    <svg source={fade} style={{ ...box, opacity: t.variant === 'dark' ? 0.14 : 0.09 }} />
    <svg source={line} style={box} />
  </>
})
