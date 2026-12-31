// `Chart`: line, area, scatter, bar and pie, in one hue up to three series (`chartColor`), under a readout that names the point being
// looked at (the one under the pointer, else the selected one, else the last): values are always text, never colour alone.
//
//   Chart ── chartModel (pure: series, scale, ticks, geometry inputs)
//   ├─ Readout      the point's x and each series' value with its unit; a legend only when there are two series or more
//   ├─ Plot         gridlines, marks, the selected and the hovered point, one hit area that follows the pointer
//   │  └─ Marks     memoised: moving the pointer redraws no mark
//   ├─ Names        x labels, as many as fit
//   ├─ NamedBars    one series of bars whose names are too long for columns: rows, name first
//   └─ Pie
//
// Drawing. GPUI paints `<svg source>` as one colour (a resvg raster used as a mask, cached by source and size), so each
// series is its own document laid over the plot, in pixel coordinates of the measured box so strokes stay 2 px. Bars are
// plain boxes (crisp, no raster) and gridlines hairline boxes. A theme switch only changes the tint.
//
// Motion. Data the reader is looking at does not ease: the hover point and the readout follow the pointer at once, and so does
// the selection while it is scrubbed or moved with the arrows. Only a click moves the selected mark, from the old point to the new.
import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { uiNameIsUnit, uiWithUnit } from '../../../../../packages/kybern-client/src/ui/catalog.ts'
import { UI_LIMITS, type UiElement, type UiJson } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { thinned, UI_DRAW } from '../../../../../packages/kybern-client/src/ui/draw.ts'
import { useControls } from '../../kit/controls.ts'
import { DURATION, EASE } from '../../motion/kit.tsx'
import { onFrame } from '../../native/frame.ts'
import { observeElementBounds, type LayoutRect } from '../../native/layout.ts'
import { PATCHED_NATIVE } from '../../native/local-build.ts'
import { alpha } from '../../transcript/kit.tsx'
import { ink, Label, REDUCED_MOTION, useTheme } from '../../ui.tsx'
import { chartColor, seriesColor, UI_FONT, useUi } from './context.tsx'
import { ringStep } from './palette.ts'
import { UI_RING_REST } from '../../../../../packages/kybern-client/src/ui/hues.ts'
import { useEcho } from './echo.ts'
import { Figures } from './figures.tsx'
import { arcPath, areaPath, bandPath, fittingTicks, linePath, niceTicks, smoothPath, svgDoc, tickLabel, type Point } from './geometry.ts'
import { LeftOut } from './leftOut.tsx'
import { bool, display, handler, keys, num, oneOf, rows, str, type Row } from './props.ts'
import { surfaceFill } from './surface.tsx'
import { textWidth, useAvailable } from './width.tsx'

const KINDS = ['line', 'bar', 'area', 'scatter', 'pie'] as const
type Kind = (typeof KINDS)[number]

export const Chart = memo(function Chart({ node }: { node: UiElement }) {
  const model = useMemo(() => chartModel(node), [node])
  // Size changes arrive after paint. A synchronous bounds read on mount can wait behind the whole transcript.
  const given = useAvailable()
  const [measured, measure] = useState(0)
  const width = measured || given
  const empty = !model.data.length || !model.series.length
  const named = useMemo(() => !empty && namesTooLong(model, width), [model, width])
  // One series has one readout line. A legend can wrap, and the notice under thinned bars can too.
  // A fractional grid column rounds differently inside an island. Let its parent place the labels inline.
  const fixed = given > 0 && Number.isInteger(given) && !empty && !named && model.kind !== 'pie' && model.series.length === 1
    && (model.kind !== 'bar' || model.total === model.data.length)
  const body = empty ? <ChartEmpty height={model.height} open={!!node.open} />
    : model.kind === 'pie' ? <Pie node={node} model={model} width={width} />
    : named ? <NamedBars node={node} model={model} width={width} />
    : <Cartesian node={node} model={model} width={width} />
  return <div cache={fixed} onLayout={({ width }) => { if (width && width > 0 && Math.abs(width - measured) >= 0.5) measure(width) }}
    testId={`ui-${node.id}`} role="img" aria-label={`${model.kind} chart of ${model.series.map(s => s.key).join(', ')} by ${model.xKey}`} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, ...(fixed ? { width: '100%', height: READOUT.height + READOUT.gap + model.height + AXIS.gap + AXIS.lineHeight } : {}) }}>{body}</div>
})

// ─── The model ────────────────────────────────────────────────────────────

interface Series { key: string; unit: string; values: number[] }
export interface ChartModel { kind: Kind; data: Row[]; xKey: string; names: string[]; numericX: number[] | null; series: Series[]; height: number; selected?: number; onSelect?: string; stacked: boolean
  /** Where each drawn point stands in the block's own data: a long series is thinned (`thinned`), and the block speaks its own indexes. */
  source: readonly number[]; total: number }

const AMOUNT = /^\s*([$€£¥]?)\s*([-+−]?[\d,]*\.?\d+)\s*([a-zA-Z%°µ][a-zA-Z°µ/²³]{0,7})?\s*$/
/** `29.2`, `"29.2"` or `"29.2 min"` as a number and the unit it was written with; NaN for anything else (a gap). A unit is the
 *  chart's `unit` or the data's own: a bare number stays bare, never a guess from its key. */
export function amount(v: UiJson | undefined): { value: number; unit: string } {
  if (typeof v === 'number') return { value: Number.isFinite(v) ? v : Number.NaN, unit: '' }
  const m = typeof v === 'string' ? AMOUNT.exec(v) : null
  return m ? { value: Number(m[2]!.replace(/,/g, '').replace('−', '-')), unit: m[1] || m[3] || '' } : { value: Number.NaN, unit: '' }
}

/** The drawn point nearest to one that was thinned out. */
const closest = (source: readonly number[], at: number) => source.reduce((best, index, i) => (Math.abs(index - at) < Math.abs(source[best]! - at) ? i : best), 0)

export function chartModel(node: UiElement): ChartModel {
  const kind = oneOf<Kind>(node.props, 'kind', KINDS, 'line')
  const every = rows(node.props, 'data')
  const first = every[0]
  const keyOf = (test: (v: UiJson) => boolean) => (first ? Object.keys(first).find(k => test(first[k]!)) : undefined)
  const xKey = str(node.props, 'x') ?? keyOf(v => typeof v === 'string') ?? keyOf(() => true) ?? ''
  const asked = keys(node.props, 'y')
  const yKeys = (asked.length ? asked : Object.keys(first ?? {}).filter(k => k !== xKey && every.some(row => Number.isFinite(amount(row[k]).value)))).slice(0, UI_DRAW.chartSeries)
  const unit = str(node.props, 'unit', '')
  const full = yKeys.map((key): Series => {
    const cells = every.map(row => amount(row[key]))
    return { key, unit: unit || cells.find(c => c.unit)?.unit || '', values: cells.map(c => c.value) }
  })
  // A pie folds what it has no room for into one part, so it needs every value; the rest draw what the eye can part.
  const at = Math.round(num(node.props, 'selected', -1))
  const kept = kind === 'pie' ? every.map((_, i) => i) : thinned(full.map(s => s.values), kind === 'bar' ? Math.max(24, Math.floor(UI_DRAW.chartBars / Math.max(1, full.length))) : UI_DRAW.chartPoints)
  // The chosen point is always one of them: the chart never names another than the block does.
  const source = kept.length < every.length && at >= 0 && at < every.length && !kept.includes(at) ? [...kept, at].sort((a, b) => a - b) : kept
  const cut = source.length < every.length
  const data = cut ? source.map(i => every[i]!) : every
  const series = cut ? full.map(s => ({ ...s, values: source.map(i => s.values[i]!) })) : full
  const numericX = kind !== 'bar' && data.length > 1 && data.every(row => typeof row[xKey] === 'number') ? data.map(row => row[xKey] as number) : null
  return {
    kind, data, xKey, series, numericX, source, total: every.length,
    // A year is a name, not a quantity: no grouping.
    names: data.map(row => { const v = row[xKey]; return typeof v === 'number' ? String(Number(v.toFixed(4))) : display(v) }),
    height: Math.max(80, Math.min(400, num(node.props, 'height', kind === 'pie' ? 160 : 180))),
    ...(at < 0 || at >= every.length ? {} : { selected: at }),
    ...(handler(node.props, 'onSelect') ? { onSelect: handler(node.props, 'onSelect')! } : {}),
    // `stacked` piles the series of a bar or area chart on each other (the readout still names each value).
    stacked: bool(node.props, 'stacked') && (kind === 'bar' || kind === 'area') && yKeys.length > 1,
  }
}

function ChartEmpty({ height, open }: { height: number; open: boolean }) {
  const t = useTheme()
  return <div style={{ height, borderRadius: 10, backgroundColor: surfaceFill(t), display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
    {!open && <Label color={t.textSecondary} size={13}>No data to chart</Label>}
  </div>
}

// ─── The selection ────────────────────────────────────────────────────────

/** The chosen point, shown before the block answers. Its mark is under the pointer (or the arrow key) already, so a reader's own
 *  choice lands at once. It travels when the block moves it, and only to the next point: there the straight way is the line itself,
 *  and a mark never floats over a value nobody measured. */
function useSelection(model: ChartModel) {
  const { dispatch, interactive } = useUi()
  // Held in the block's own indexes: which points are drawn may change under it.
  const [picked, setPicked] = useEcho<number | undefined>(model.selected, model.selected !== undefined && !!model.onSelect)
  const selected = picked === undefined ? undefined : model.total === model.source.length ? picked : closest(model.source, picked)
  const shown = useRef({ at: selected, mine: false, travel: false })
  if (shown.current.at !== selected) {
    const { at, mine } = shown.current
    shown.current = { at: selected, mine: false, travel: !mine && at !== undefined && selected !== undefined && Math.abs(at - selected) === 1 }
  }
  const last = useRef(0), pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const can = interactive && !!model.onSelect
  /** A scrub sends at most one point per `minIntervalMs`, and always the last. */
  const select = (i: number) => {
    if (!can || i === selected) return
    shown.current.mine = true
    const at = model.source[i] ?? i
    setPicked(at)
    clearTimeout(pending.current)
    const send = () => { last.current = Date.now(); dispatch(model.onSelect!, [at]) }
    const wait = UI_LIMITS.minIntervalMs - (Date.now() - last.current)
    if (wait <= 0) send(); else pending.current = setTimeout(send, wait)
  }
  return { selected, select, travel: shown.current.travel, can }
}

// ─── The readout ──────────────────────────────────────────────────────────

/** The line over the plot. One series is its own legend; with more, each value stands beside its colour and its name, in a slot
 *  as wide as its longest value, so nothing shifts while the pointer moves. */
function Readout({ model, index }: { model: ChartModel; index: number }) {
  const t = useTheme()
  const many = model.series.length > 1
  const text = (s: Series, i: number) => { const v = s.values[i]; return v === undefined || !Number.isFinite(v) ? '—' : uiWithUnit(v, s.unit) }
  const slots = useMemo(() => many ? model.series.map(s => {
    const stride = Math.ceil(s.values.length / 60)
    let width = 0
    for (let j = 0; j < s.values.length; j += stride) width = Math.max(width, textWidth(text(s, j), 12))
    return Math.ceil(width * 1.12)
  }) : [], [model])
  const name = <Label color={t.textSecondary} size={12} lineHeight={18} weight={500} truncate>{model.numericX && (model.xKey.length > 1 || model.kind === 'scatter') ? `${model.xKey} ${model.names[index]}` : model.names[index] ?? ''}</Label>
  if (!many) {
    const s = model.series[0]!
    const named = s.key.length > 1 && !uiNameIsUnit(s.key, s.unit) && s.key !== 'value'
    return <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'baseline', gap: 8, height: READOUT.height, minWidth: 0 }}>
      <Figures text={text(s, index)} color={t.text} size={14} lineHeight={20} weight={600} />
      {named && <Label color={t.textSecondary} size={12} lineHeight={18} truncate>{s.key}</Label>}
      {name}
    </div>
  }
  return <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', columnGap: 16, rowGap: 2, flexWrap: 'wrap', minHeight: 20, minWidth: 0 }}>
    {model.series.map((s, i) => {
      return <div key={s.key} style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0 }}>
        <div style={{ width: 8, height: 8, borderRadius: model.kind === 'bar' ? 2 : 4, flexShrink: 0, backgroundColor: chartColor(t, i, model.series.length) }} />
        <Label color={t.textSecondary} size={12} lineHeight={18} truncate>{s.key}</Label>
        <div style={{ display: 'flex', minWidth: slots[i] }}><Figures text={text(s, index)} color={t.text} size={12} lineHeight={18} weight={600} /></div>
      </div>
    })}
    {name}
  </div>
}

// ─── Lines, areas, points and columns ─────────────────────────────────────

const AXIS = { size: 11, lineHeight: 14, gap: 8 } as const
const READOUT = { height: 20, gap: 12 } as const
const COLUMN = { one: 28, many: 14 } as const

/** Moves carry window coordinates. Keep the painted origin while the pointer is here, including across scrolls and resizes.
 *  Land the first change immediately. If a mouse sends several points in one frame, take only its last one at the next tick. */
export function useChartHover() {
  const renderer = useGpuix()?.renderer
  const ref = useRef<PublicInstance | null>(null)
  const [hover, setHover] = useState<number | null>(null)
  const latest = useRef<number | null>(null)
  const frame = useRef<(() => void) | undefined>(undefined)
  const origin = useRef<LayoutRect | null>(null)
  const stop = useRef<(() => void) | undefined>(undefined)
  function bounds() {
    if (!ref.current || !renderer) return null
    if (!PATCHED_NATIVE) return renderer.getElementBounds?.(ref.current.id)
    if (!stop.current) stop.current = observeElementBounds(renderer, ref.current, ({ rect }) => { origin.current = rect })
    return origin.current ??= renderer.getElementBounds?.(ref.current.id) ?? null
  }
  function reset() {
    stop.current?.()
    stop.current = undefined
    origin.current = null
    frame.current?.()
    frame.current = undefined
    latest.current = null
  }
  useLayoutEffect(() => reset, [])
  function move(i: number | null) {
    if (latest.current === i) return
    latest.current = i
    if (frame.current) return
    setHover(i)
    frame.current = onFrame(() => {
      if (latest.current !== i) {
        i = latest.current
        setHover(i)
      } else {
        frame.current?.()
        frame.current = undefined
      }
    })
  }
  return { ref, bounds, hover, latest, move, leave() { reset(); setHover(null) } }
}

function Cartesian({ node, model, width }: { node: UiElement; model: ChartModel; width: number }) {
  const t = useTheme()
  const c = useControls()
  const { interactive } = useUi()
  const { selected, select, travel, can } = useSelection(model)
  const { ref, bounds, hover: point, move, leave } = useChartHover()
  const pressed = useRef(false)
  const shape = useMemo(() => plotShape(model, width), [model, width])
  const { plotW, height, ticks, xAt, yAt, top } = shape
  const grid = useMemo(() => ticks.map(v => <div key={v} style={{ position: 'absolute', left: 0, right: 0, top: Math.round(yAt(v)), height: 1, backgroundColor: ink(t, v === 0 ? (t.contrast ? 0.3 : 0.12) : t.contrast ? 0.16 : 0.06), pointerEvents: 'none' }} />), [shape, t])
  const scale = useMemo(() => <div style={{ position: 'relative', flexGrow: 1, height, minWidth: 0 }}>
    {ticks.map(v => <div key={v} style={{ position: 'absolute', left: 8, top: yAt(v) - AXIS.lineHeight / 2, height: AXIS.lineHeight, display: 'flex' }}>
      <Label color={t.textSecondary} size={AXIS.size} lineHeight={AXIS.lineHeight} style={{ whiteSpace: 'nowrap' }}>{tickText(v, model)}</Label>
    </div>)}
  </div>, [shape, t, model])
  const n = model.data.length
  const hover = point !== null && point < n ? point : null
  const shown = hover ?? selected ?? n - 1
  const columns = model.kind === 'bar'
  const guide = !columns && hover !== null && hover !== selected ? place(Math.round(xAt(hover)), 0, false) : null

  const at = (x: number | undefined): number | null => {
    const b = bounds()
    return b && x !== undefined ? shape.nearest(x - b.x) : null
  }
  const follow = (e: { x?: number }) => {
    const i = at(e.x)
    if (i === null) return
    move(i)
    if (pressed.current) select(i)
  }
  const mark = selected !== undefined ? selected : null
  return <>
    <Readout model={model} index={shown} />
    <div style={{ display: 'flex', flexDirection: 'row', minWidth: 0, marginTop: READOUT.gap }}>
      <div ref={ref} testId={`ui-${node.id}-plot`}
        style={{ position: 'relative', width: plotW, height, flexShrink: 0, borderRadius: 4, ...(can ? { cursor: 'pointer', focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 4 } } : {}) }}
        {...(interactive ? {
          onMouseMove: (e: { x?: number; pressedButton?: number }) => { if (pressed.current && e.pressedButton !== 0) pressed.current = false; follow(e) },
          onMouseDown: (e: { x?: number }) => { const i = at(e.x); if (i !== null) { pressed.current = true; select(i) } },
          onMouseUp: () => { pressed.current = false },
          onMouseLeave: () => { pressed.current = false; leave() },
        } : {})}
        {...(can ? { tabIndex: 0, role: 'slider', 'aria-label': model.xKey || 'Point', 'aria-valuetext': model.names[shown], onKeyDown: (e: { key?: string; preventDefault?: () => void }) => {
          // The arrows move the selection a point at a time, as they would a slider's thumb.
          const from = selected ?? n - 1
          const to = e.key === 'right' || e.key === 'up' ? from + 1 : e.key === 'left' || e.key === 'down' ? from - 1 : e.key === 'home' ? 0 : e.key === 'end' ? n - 1 : null
          if (to === null) return
          e.preventDefault?.()
          select(Math.max(0, Math.min(n - 1, to)))
        } } : {})}>
        {grid}
        {columns && hover !== null && <div style={{ position: 'absolute', top: 0, height, left: shape.band * hover, width: shape.band, borderRadius: 6, backgroundColor: ink(t, 0.045), pointerEvents: 'none' }} />}
        {guide && <div paintTransform={guide.paintTransform} style={{ position: 'absolute', ...guide.at, height, width: 1, backgroundColor: ink(t, 0.16), pointerEvents: 'none' }} />}
        {!columns && mark !== null && <Rule x={xAt(mark)} height={height} travel={travel} />}
        <Marks model={model} shape={shape} active={columns ? mark : null} />
        {/* The newest point is the one the readout names until the reader looks at another. */}
        {(model.kind === 'line' || model.kind === 'area') && mark === null && hover === null && n > 1 && (() => { const v = top(n - 1, 0); return Number.isFinite(v) ? <End x={xAt(n - 1)} y={yAt(v)} color={chartColor(t, 0, model.series.length)} /> : null })()}
        {!columns && [hover !== null && hover !== mark ? hover : null, mark].map((i, k) => i === null ? null : model.series.map((s, j) => {
          const v = top(i, j)
          return Number.isFinite(v) ? <Dot key={`${k}:${s.key}`} x={xAt(i)} y={yAt(v)} color={chartColor(t, j, model.series.length)} travel={k === 1 && travel} big={k === 1} /> : null
        }))}
      </div>
      {scale}
    </div>
    <Names model={model} shape={shape} active={hover ?? mark} />
    {/* A thinned line still has its shape and every peak; a missing column is a value nobody sees. */}
    {columns && n < model.total && <div style={{ display: 'flex', marginTop: 8 }}><LeftOut shown={n} total={model.total} noun="bars" /></div>}
  </>
}

/** The short unit marks read on an axis too ("20%", "14°", "$40"); a word there would repeat on every line. */
const tickText = (v: number, model: ChartModel) => { const unit = model.series.every(s => s.unit === model.series[0]!.unit) ? model.series[0]!.unit : ''; return uiWithUnit(tickLabel(v).replace(/^-/, '−'), /^(\p{Sc}$|[%°])/u.test(unit) ? unit.replace(/^°.*/, '°') : '') }

interface PlotShape {
  plotW: number; height: number; lo: number; hi: number; ticks: number[]; band: number
  xAt: (i: number) => number; yAt: (v: number) => number; nearest: (x: number) => number
  /** Where a series' mark ends and starts at a point: stacked, on the series below it; else at zero. */
  top: (i: number, series: number) => number; base: (i: number, series: number) => number
}

/** The scale, from the model and the width: pure, so a hover never recomputes it. */
export function plotShape(model: ChartModel, width: number): PlotShape {
  const { kind, series, stacked, height, numericX } = model
  const n = model.data.length
  const value = (i: number, k: number) => series[k]!.values[i] ?? Number.NaN
  const top = (i: number, k: number): number => stacked ? series.slice(0, k + 1).reduce((sum, _, j) => sum + (value(i, j) || 0), 0) : value(i, k)
  const base = (i: number, k: number) => (stacked && k > 0 ? top(i, k - 1) : 0)
  const all: number[] = []
  for (let i = 0; i < n; i++) for (let k = 0; k < series.length; k++) { const v = top(i, k); if (Number.isFinite(v)) all.push(v) }
  let min = all.length ? Math.min(...all) : 0, max = all.length ? Math.max(...all) : 1
  if (kind === 'bar' || kind === 'area') { min = Math.min(0, min); max = Math.max(0, max) }
  const ticks = fittingTicks(min, max, Math.max(2, Math.min(5, Math.floor(height / 34))))
  const lo = ticks[0]!, hi = ticks[ticks.length - 1]!
  // The axis stands at the trailing edge, where the newest value is, so the plot starts on the block's own edge.
  const gutter = Math.ceil(Math.max(...ticks.map(v => textWidth(tickText(v, model), AXIS.size)))) + 12
  const plotW = Math.max(40, Math.floor(width - gutter))
  const band = plotW / Math.max(1, n)
  const [xlo, xhi] = numericX ? [Math.min(...numericX), Math.max(...numericX)] : [0, Math.max(1, n - 1)]
  const pad = 5
  const xAt = (i: number) => kind === 'bar' ? band * (i + 0.5)
    : n === 1 ? plotW / 2 : pad + ((numericX ? numericX[i]! - xlo : i) / ((xhi - xlo) || 1)) * (plotW - pad * 2)
  const yAt = (v: number) => height - ((v - lo) / ((hi - lo) || 1)) * height
  const nearest = (x: number) => {
    if (kind === 'bar') return Math.max(0, Math.min(n - 1, Math.floor(x / band)))
    if (!numericX) return Math.max(0, Math.min(n - 1, Math.round(((x - pad) / Math.max(1, plotW - pad * 2)) * (n - 1))))
    let best = 0
    for (let i = 1; i < n; i++) if (Math.abs(xAt(i) - x) < Math.abs(xAt(best) - x)) best = i
    return best
  }
  return { plotW, height, lo, hi, ticks, band, xAt, yAt, nearest, top, base }
}

const Marks = memo(function Marks({ model, shape, active }: { model: ChartModel; shape: PlotShape; active: number | null }) {
  const t = useTheme()
  if (model.kind === 'bar') return <Bars model={model} shape={shape} active={active} />
  return <Lines model={model} shape={shape} dark={t.variant === 'dark'} />
})

/** Up to this many points a line is drawn as a curve. */
const SMOOTH = 80
export const LINE = 'stroke="#000" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"'
/** Full at the line's highest point, gone at the floor. The colour is the tint's: only its alpha is read. */
export const FADE = '<defs><linearGradient id="f" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#000" stop-opacity="1"/><stop offset="1" stop-color="#000" stop-opacity="0"/></linearGradient></defs>'
function Lines({ model, shape, dark }: { model: ChartModel; shape: PlotShape; dark: boolean }) {
  const t = useTheme()
  const { kind, series, stacked } = model
  const { plotW, height, xAt, yAt, top, base, lo, hi } = shape
  const n = model.data.length
  // The strokes may reach the plot's edge: the documents are a little taller and wider than the plot, so none is cut.
  const over = 4
  const layers = useMemo(() => series.map((s, k) => {
    const points = s.values.map((_, i): Point | null => { const v = top(i, k); return Number.isFinite(v) ? { x: xAt(i) + over, y: yAt(v) + over } : null })
    if (!points.some(Boolean)) return null
    // Match the renderer's f32 coordinates: two numerically different inputs can be the same sprite.
    const dots = (r: number, which: (p: Point | null, i: number) => boolean) => points.map((p, i) => (p && which(p, i) ? `<circle cx="${Math.fround(p.x)}" cy="${Math.fround(p.y)}" r="${r}" fill="#000"/>` : '')).join('')
    // A point between two gaps has no line to be on; it still happened.
    const lonely = (_: Point | null, i: number) => !points[i - 1] && !points[i + 1]
    const zero = yAt(Math.max(lo, Math.min(0, hi))) + over
    let fill = '', line = ''
    if (kind === 'scatter') line = dots(4, () => true)
    else {
      // A stacked band is bounded by straight lines, and so many points draw their own curve.
      const smooth = !stacked && n <= SMOOTH
      line = `<path d="${smooth ? smoothPath(points) : linePath(points)}" ${LINE}/>` + dots(3, lonely)
      // One line alone gets a faint ground under it, down to the plot's floor.
      const area = kind === 'line' && series.length === 1 ? areaPath(points, height + over, smooth)
        : kind !== 'area' ? ''
        : stacked ? bandPath(points, points.map((_, i) => ({ x: xAt(i) + over, y: yAt(base(i, k)) + over })))
        : areaPath(points, zero, smooth)
      // A lone point or a run of gaps has no area. Even an empty path costs a full plot-sized mask.
      if (area) fill = `<path d="${area}" fill="${stacked ? '#000' : 'url(#f)'}"/>`
    }
    const w = plotW + over * 2, h = height + over * 2
    if (fill && !stacked) fill = FADE + fill
    return { key: s.key, line: svgDoc(w, h, line), fill: fill ? svgDoc(w, h, fill) : null }
  }), [model, shape])
  // The wash says where, the line says how much: it fades to nothing at the floor. Stacked bands stay even, so they part.
  const wash = (stacked ? 0.2 : kind === 'line' ? 0.09 : 0.14) * (dark ? 1.3 : 1)
  const box = { position: 'absolute', left: -over, top: -over, width: plotW + over * 2, height: height + over * 2, pointerEvents: 'none' } as const
  return <>
    {layers.map((layer, i) => layer?.fill && <svg key={`${layer.key}:fill`} source={layer.fill} style={{ ...box, color: chartColor(t, i, series.length), opacity: wash }} />)}
    {layers.map((layer, i) => layer && <svg key={layer.key} source={layer.line} style={{ ...box, color: chartColor(t, i, series.length), ...(kind === 'scatter' ? { opacity: 0.85 } : {}) }} />)}
  </>
}

function Bars({ model, shape, active }: { model: ChartModel; shape: PlotShape; active: number | null }) {
  const t = useTheme()
  const { series, stacked } = model
  const { band, yAt, top, base, lo, hi } = shape
  const side = series.length > 1 && !stacked
  const gap = side ? (band / series.length > 14 ? 4 : 2) : 0
  // Thin marks: a column is never wider than it needs to be read, and what is left of its band is air.
  const column = Math.max(1, side ? Math.min(COLUMN.many, (band * 0.7 - gap * (series.length - 1)) / series.length) : Math.min(COLUMN.one, band * (band < 8 ? 0.8 : 0.56)))
  const group = side ? column * series.length + gap * (series.length - 1) : column
  const zero = Math.round(yAt(Math.max(lo, Math.min(0, hi))))
  return <>{model.data.map((_, i) => series.map((s, k) => {
    const v = top(i, k)
    if (!Number.isFinite(v) || (stacked && !s.values[i])) return null
    // Stacked: each segment from the one below, a 2 px gap between them, only the top one rounded.
    // Whole pixels, or a column's foot stands a hair off the line it grows from.
    const from = stacked ? Math.round(yAt(base(i, k))) - (k > 0 ? 2 : 0) : zero
    const y = Math.round(yAt(v)), start = Math.min(y, from), h = Math.max(v === 0 ? 0 : 1, Math.abs(from - y))
    const last = !stacked || series.slice(k + 1).every(next => !next.values[i])
    const r = last ? Math.min(4, column / 2, h) : 0
    const up = y <= zero
    return <div key={`${i}:${s.key}`} style={{ position: 'absolute', left: band * i + (band - group) / 2 + (side ? k * (column + gap) : 0), width: column, top: start, height: h,
      backgroundColor: chartColor(t, k, series.length), opacity: active === null || active === i ? 1 : 0.35, pointerEvents: 'none',
      ...(up ? { borderTopLeftRadius: r, borderTopRightRadius: r } : { borderBottomLeftRadius: r, borderBottomRightRadius: r }) }} />
  }))}</>
}

/** Where a mark goes: a transform, so its travel costs no layout and turns around from wherever it is. */
function place(x: number, y: number, travel: boolean) {
  return PATCHED_NATIVE ? { paintTransform: { initial: false as const, animate: { translateX: x, translateY: y }, transition: { duration: travel && !REDUCED_MOTION ? DURATION.fast : 0, ease: [...EASE.out] as [number, number, number, number] } }, at: { left: 0, top: 0 } } : { paintTransform: undefined, at: { left: x, top: y } }
}
function Rule({ x, height, travel }: { x: number; height: number; travel: boolean }) {
  const t = useTheme()
  const p = place(Math.round(x), 0, travel)
  return <div paintTransform={p.paintTransform} style={{ position: 'absolute', ...p.at, width: 1, height, backgroundColor: ink(t, 0.28), pointerEvents: 'none' }} />
}
function Dot({ x, y, color, travel, big }: { x: number; y: number; color: string; travel: boolean; big: boolean }) {
  const t = useTheme()
  const size = big ? 13 : 10
  const p = place(x - size / 2, y - size / 2, travel)
  return <div paintTransform={p.paintTransform} style={{ position: 'absolute', ...p.at, width: size, height: size, borderRadius: size / 2, borderWidth: 2, borderColor: t.surface, backgroundColor: color, pointerEvents: 'none' }} />
}

/** Where a line ends: its point in a faint halo. */
function End({ x, y, color }: { x: number; y: number; color: string }) {
  return <>
    <div style={{ position: 'absolute', left: x - 9, top: y - 9, width: 18, height: 18, borderRadius: 9, backgroundColor: alpha(color, 0.18), pointerEvents: 'none' }} />
    <Dot x={x} y={y} color={color} travel={false} big={false} />
  </>
}

/** The names under the plot: a scale for numbers, else as many of the points' own names as fit, always the first and the last. */
function Names({ model, shape, active }: { model: ChartModel; shape: PlotShape; active: number | null }) {
  const t = useTheme()
  const { plotW, xAt, band } = shape
  const n = model.names.length
  const labels = useMemo((): { key: number; text: string; x: number; index: number | null }[] => {
    if (model.numericX) {
      const lo = Math.min(...model.numericX), hi = Math.max(...model.numericX), whole = model.numericX.every(Number.isInteger)
      const from = xAt(model.numericX.indexOf(lo)), to = xAt(model.numericX.indexOf(hi))
      return niceTicks(lo, hi, Math.max(2, Math.min(n - 1, Math.floor(plotW / 64)))).filter(v => v >= lo && v <= hi && (!whole || Number.isInteger(v)))
        .map(v => ({ key: v, text: String(v).replace(/^-/, '−'), x: from + ((v - lo) / ((hi - lo) || 1)) * (to - from), index: null }))
    }
    const wide = Math.min(140, Math.max(24, ...model.names.map(name => textWidth(name, AXIS.size)))) + 16
    const every = model.kind === 'bar' && n <= 12 ? 1 : Math.max(1, Math.ceil((n * wide * 1.15) / Math.max(1, plotW)))
    return model.names.map((text, i) => ({ key: i, text, x: xAt(i), index: i }))
      .filter(({ index: i, x }) => i === n - 1 || (i! % every === 0 && (every === 1 || xAt(n - 1) - x >= wide * 1.4)))
  }, [model, shape])
  const placed = useMemo(() => labels.map(label => {
    const box = model.kind === 'bar' && n <= 12 ? Math.max(28, band - 4) : Math.min(140, textWidth(label.text, AXIS.size) * 1.08 + 4)
    // The first and the last stay inside the plot, on its edges.
    const left = Math.max(0, Math.min(plotW - box, label.x - box / 2))
    return { ...label, box, left }
  }), [labels, shape])
  return <div style={{ position: 'relative', height: AXIS.lineHeight, marginTop: AXIS.gap, width: plotW }}>
    {plotW > 0 && placed.map(label => {
      const { box, left } = label
      return <div key={label.key} style={{ position: 'absolute', top: 0, height: AXIS.lineHeight, width: box, left, display: 'flex', flexDirection: 'row', justifyContent: left <= 0 ? 'flex-start' : left >= plotW - box ? 'flex-end' : 'center' }}>
        <Label color={label.index !== null && label.index === active ? t.text : t.textSecondary} size={AXIS.size} lineHeight={AXIS.lineHeight} truncate>{label.text}</Label>
      </div>
    })}
  </div>
}

// ─── Bars with long names ─────────────────────────────────────────────────

/** One series of few bars whose names would be cut under columns. */
function namesTooLong(model: ChartModel, width: number): boolean {
  const n = model.data.length
  if (model.kind !== 'bar' || model.series.length !== 1 || n > 12 || model.series[0]!.values.some(v => v < 0)) return false
  const band = (width - 40) / Math.max(1, n)
  return Math.max(...model.names.map(name => textWidth(name, AXIS.size))) > band - 6
}

function NamedBars({ node, model, width }: { node: UiElement; model: ChartModel; width: number }) {
  const t = useTheme()
  const c = useControls()
  const { selected, select, can } = useSelection(model)
  const s = model.series[0]!
  const texts = s.values.map(v => (Number.isFinite(v) ? uiWithUnit(v, s.unit) : '—'))
  const nameW = Math.min(width * 0.46, Math.max(...model.names.map(name => textWidth(name, 13))) + 4)
  const valueW = Math.max(...texts.map(text => textWidth(text, 13) * 1.1)) + 4
  const barW = Math.max(24, width - nameW - valueW - 24)
  const max = Math.max(1e-9, ...s.values.filter(Number.isFinite))
  return <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
    {model.names.map((name, i) => <div key={i} testId={`ui-${node.id}-point-${i}`} aria-label={`${name}: ${texts[i]}`} {...(can ? { role: 'button', tabIndex: 0, onClick: () => select(i), onKeyDown: (e: { key?: string }) => { if (e.key === 'enter' || e.key === 'space') select(i) } } : {})}
      style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 30, paddingTop: 3, paddingBottom: 3, borderRadius: 6, ...(can ? { cursor: 'pointer', hover: { backgroundColor: ink(t, 0.04) }, focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } } : {}) }}>
      <div style={{ width: nameW, flexShrink: 0, display: 'flex' }}><text style={{ color: t.text, fontSize: 13, lineHeight: 18, fontFamily: UI_FONT, lineClamp: 2, minWidth: 0 }}>{name}</text></div>
      <div style={{ width: barW, flexShrink: 0, height: 10, display: 'flex' }}>
        <div style={{ width: Math.max(Number.isFinite(s.values[i]) && s.values[i] ? 2 : 0, ((s.values[i] || 0) / max) * barW), height: 10, borderRadius: 3, backgroundColor: chartColor(t, 0, 1), opacity: selected === undefined || selected === i ? 1 : 0.35 }} />
      </div>
      <div style={{ flexGrow: 1, display: 'flex', justifyContent: 'flex-end' }}><Label color={t.text} size={13} lineHeight={18} weight={500} style={{ whiteSpace: 'nowrap' }}>{texts[i]!}</Label></div>
    </div>)}
  </div>
}

// ─── Pie ──────────────────────────────────────────────────────────────────

const SLICES = 6
const Slice = memo(function Slice({ source, size, color, dim }: { source: string; size: number; color: string; dim: boolean }) {
  return <svg source={source} style={{ position: 'absolute', left: 0, top: 0, width: size, height: size, color, opacity: dim ? 0.35 : 1, pointerEvents: 'none' }} />
})

function Pie({ node, model, width }: { node: UiElement; model: ChartModel; width: number }) {
  const t = useTheme()
  const c = useControls()
  const { selected, select, can } = useSelection(model)
  const { ref, bounds, hover, latest, move, leave } = useChartHover()
  const s = model.series[0]!
  const size = Math.min(model.height, 200, width)
  const { parts, total, cut } = useMemo(() => {
    const values = s.values.map(v => Math.max(0, v || 0))
    const total = values.reduce((a, b) => a + b, 0) || 1
    // Past six the rest is one part: more hues than that cannot be told apart.
    const cut = values.length > SLICES
    const head = values.slice(0, cut ? SLICES - 1 : SLICES).map((v, i) => ({ name: model.names[i]!, value: v }))
    if (cut) head.push({ name: `${values.length - SLICES + 1} more`, value: values.slice(SLICES - 1).reduce((a, b) => a + b, 0) })
    let at = 0
    // A 2 px gap between neighbours, as between stacked fills.
    const gap = head.length > 1 ? 1 / (size / 2) : 0
    return { total, cut, parts: head.map(part => {
      const start = at, end = at + (part.value / total) * Math.PI * 2
      at = end
      return { ...part, end, share: Math.round((part.value / total) * 100), source: part.value > 0 ? svgDoc(size, size, `<path d="${arcPath(size / 2, size / 2, size / 2, size * 0.395, start + gap, Math.max(start + gap, end - gap))}" fill="#000"/>`) : null }
    }) }
  }, [model, size])
  const active = hover !== null && hover < parts.length ? hover : selected !== undefined && selected < parts.length ? selected : null
  const over = (e: { x?: number; y?: number }): number | null => {
    const b = bounds()
    if (!b || e.x === undefined || e.y === undefined) return null
    const x = e.x - b.x - size / 2, y = e.y - b.y - size / 2, r = Math.hypot(x, y)
    if (r > size / 2 || r < size * 0.36) return null
    const angle = (Math.atan2(x, -y) + Math.PI * 2) % (Math.PI * 2)
    return parts.findIndex(p => angle <= p.end)
  }
  // What is folded together is nobody's: it takes the grey.
  const hue = (i: number) => (cut && i === parts.length - 1 ? (t.contrast ? seriesColor(t, 6) : UI_RING_REST[t.variant]) : t.contrast ? seriesColor(t, i) : ringStep(t.variant, i))
  const beside = width >= size + 24 + 180
  const shown = active === null ? null : parts[active]
  return <div style={{ display: 'flex', flexDirection: beside ? 'row' : 'column', alignItems: beside ? 'center' : 'stretch', gap: beside ? 28 : 16, minWidth: 0 }}>
    <div cache ref={ref} onMouseMove={(e: { x?: number; y?: number }) => move(over(e))} onMouseLeave={leave} onClick={() => { if (latest.current !== null && latest.current < parts.length) select(latest.current) }}
      style={{ position: 'relative', width: size, height: size, flexShrink: 0, alignSelf: 'center' }}>
      {parts.map((part, i) => part.source && <Slice key={i} source={part.source} size={size} color={hue(i)} dim={active !== null && active !== i} />)}
      <div style={{ position: 'absolute', left: 0, top: 0, width: size, height: size, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none' }}>
        <text style={{ color: t.text, fontSize: 22, lineHeight: 28, fontWeight: 600, fontFamily: UI_FONT }}>{shown ? `${shown.share}%` : s.unit === '%' ? '' : uiWithUnit(total, s.unit)}</text>
        {(shown || s.unit !== '%') && <div style={{ display: 'flex', maxWidth: size * 0.62 }}><Label color={t.textSecondary} size={12} lineHeight={16} truncate>{shown ? shown.name : 'Total'}</Label></div>}
      </div>
    </div>
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0, maxWidth: beside ? 300 : undefined }} onMouseLeave={leave}>
      {parts.map((part, i) => <div key={i} testId={`ui-${node.id}-slice-${i}`} onMouseEnter={() => move(i)} aria-label={`${part.name}: ${part.share}%`} {...(can ? { role: 'button', tabIndex: 0, onClick: () => select(i), onKeyDown: (e: { key?: string }) => { if (e.key === 'enter' || e.key === 'space') select(i) } } : {})}
        style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8, height: 28, paddingLeft: 8, paddingRight: 8, marginLeft: -8, marginRight: -8, borderRadius: 8, backgroundColor: i === active ? ink(t, 0.05) : undefined, ...(can ? { cursor: 'pointer', focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: -2 } } : {}) }}>
        <div style={{ width: 8, height: 8, borderRadius: 4, flexShrink: 0, backgroundColor: hue(i) }} />
        <div style={{ display: 'flex', flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }}><Label color={t.text} size={13} lineHeight={18} truncate>{part.name}</Label></div>
        {s.unit !== '%' && <Label color={t.textSecondary} size={13} lineHeight={18}>{uiWithUnit(part.value, s.unit)}</Label>}
        <div style={{ display: 'flex', width: 38, justifyContent: 'flex-end' }}><Label color={t.text} size={13} lineHeight={18} weight={500}>{`${part.share}%`}</Label></div>
      </div>)}
    </div>
  </div>
}
