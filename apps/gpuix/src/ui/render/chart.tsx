// `Chart`: line, area, scatter, bar and pie, in the series colours (`seriesColor`), with a readout line that names the
// point under the pointer (else the selected one, else the last): the values are always text, never colour alone.
//
// Drawing. GPUI paints `<svg source>` as one colour (a resvg raster used as a mask, cached by source and size), so each
// series is its own document laid over the plot, in pixel coordinates of the measured box so strokes stay 2 px. Bars are
// plain boxes (crisp, no raster), gridlines hairline boxes, and the selection marker two boxes: hovering changes no SVG.
// A data change re-rasterises one document per series; a theme switch only changes the tint.
import { memo, useMemo, useState } from 'react'
import type { UiElement, UiJson } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { useBoxWidth } from '../../usage/useBoxWidth.ts'
import { alpha } from '../../transcript/kit.tsx'
import { ink, Label, useTheme } from '../../ui.tsx'
import { seriesColor, useUi } from './context.tsx'
import { TABULAR } from './data.tsx'
import { arcPath, areaPath, bandPath, linePath, niceTicks, svgDoc, tickLabel, yDomain, type Point } from './geometry.ts'
import { bool, display, handler, keys, num, oneOf, rows, str, type Row } from './props.ts'

const KINDS = ['line', 'bar', 'area', 'scatter', 'pie'] as const
type Kind = (typeof KINDS)[number]
const X_LABEL = 72

export const Chart = memo(function Chart({ node }: { node: UiElement }) {
  const kind = oneOf<Kind>(node.props, 'kind', KINDS, 'line')
  const data = rows(node.props, 'data').slice(0, 500)
  const xKey = str(node.props, 'x') ?? firstKey(data, v => typeof v === 'string') ?? firstKey(data, () => true) ?? ''
  const asked = keys(node.props, 'y')
  const yKeys = (asked.length ? asked : Object.keys(data[0] ?? {}).filter(k => k !== xKey && typeof data[0]![k] === 'number')).slice(0, 8)
  const height = Math.max(80, Math.min(400, num(node.props, 'height', kind === 'pie' ? 160 : 180)))
  const selected = num(node.props, 'selected')
  const onSelect = handler(node.props, 'onSelect')
  const unit = str(node.props, 'unit', '')
  // `stacked` piles the series of a bar or area chart on each other (the readout still names each value).
  const stacked = bool(node.props, 'stacked') && (kind === 'bar' || kind === 'area') && yKeys.length > 1
  const props = { node, data, xKey, yKeys, height, selected: selected === undefined ? undefined : Math.round(selected), onSelect, unit, stacked }
  if (!data.length || !yKeys.length) return <ChartEmpty height={height} />
  return kind === 'pie' ? <Pie {...props} /> : <Cartesian kind={kind} {...props} />
})

type ChartProps = { node: UiElement; data: Row[]; xKey: string; yKeys: string[]; height: number; selected?: number; onSelect?: string; unit: string; stacked: boolean }

function firstKey(data: Row[], test: (v: UiJson) => boolean): string | undefined {
  const row = data[0]
  return row ? Object.keys(row).find(k => test(row[k]!)) : undefined
}
const value = (row: Row | undefined, key: string): number => {
  const v = row?.[key]
  return typeof v === 'number' ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : Number.NaN
}

function ChartEmpty({ height }: { height: number }) {
  const t = useTheme()
  return <div style={{ height, borderRadius: 8, backgroundColor: ink(t, 0.03) }} />
}

/** The line above the plot: the active point's x and every series' value, each beside its colour. */
function Readout({ data, xKey, yKeys, index, unit }: { data: Row[]; xKey: string; yKeys: string[]; index: number; unit: string }) {
  const t = useTheme()
  const row = data[index]
  return <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 14, flexWrap: 'wrap', minHeight: 20 }}>
    <Label color={t.textSecondary} size={12} weight={500} style={TABULAR}>{display(row?.[xKey])}</Label>
    {yKeys.map((key, i) => <div key={key} style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 6 }}>
      <div style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: seriesColor(t, i) }} />
      {yKeys.length > 1 && <Label color={t.textSecondary} size={12}>{key}</Label>}
      <Label color={t.text} size={12} weight={600} style={TABULAR}>{`${display(row?.[key])}${unit && Number.isFinite(value(row, key)) ? ` ${unit}` : ''}`}</Label>
    </div>)}
  </div>
}

function Cartesian({ kind, node, data, xKey, yKeys, height, selected, onSelect, unit, stacked }: ChartProps & { kind: Exclude<Kind, 'pie'> }) {
  const t = useTheme()
  const { dispatch, interactive } = useUi()
  const [ref, width] = useBoxWidth()
  const [hover, setHover] = useState<number | null>(null)
  const n = data.length
  // Where each series' value ends (`top`) and starts (`base`): stacked, on the series below; else at zero.
  const top = (row: Row | undefined, k: number) => stacked ? yKeys.slice(0, k + 1).reduce((sum, key) => sum + (value(row, key) || 0), 0) : value(row, yKeys[k]!)
  const base = (row: Row | undefined, k: number) => (stacked && k > 0 ? top(row, k - 1) : 0)
  const all = stacked ? data.map(row => top(row, yKeys.length - 1)) : data.flatMap(row => yKeys.map(k => value(row, k)))
  const [lo, hi] = yDomain(all, kind === 'bar' || kind === 'area')
  const ticks = niceTicks(lo, hi, Math.max(2, Math.min(5, Math.floor(height / 44)))).filter(v => v >= lo - 1e-9 && v <= hi + 1e-9)
  const gutter = Math.max(...ticks.map(v => tickLabel(v).length)) * 6.6 + 8
  const plotW = Math.max(0, width - gutter)
  const numericX = kind !== 'bar' && data.every(row => typeof row[xKey] === 'number')
  const xs = data.map(row => row[xKey] as number)
  const [xlo, xhi] = numericX ? [Math.min(...xs), Math.max(...xs)] : [0, Math.max(1, n - 1)]
  const pad = kind === 'bar' ? 0 : 6
  const band = plotW / Math.max(1, n)
  const xAt = (i: number) => kind === 'bar' ? band * (i + 0.5)
    : n === 1 && !numericX ? plotW / 2 : pad + ((numericX ? xs[i]! - xlo : i) / ((xhi - xlo) || 1)) * (plotW - pad * 2)
  const yAt = (v: number) => height - ((v - lo) / ((hi - lo) || 1)) * height
  const layers = useMemo(() => {
    if (plotW <= 0 || kind === 'bar') return []
    return yKeys.map((key, k) => {
      const points = data.map((row, i): Point | null => { const v = top(row, k); return Number.isFinite(v) ? { x: xAt(i), y: yAt(v) } : null })
      let body = ''
      if (kind === 'area' && stacked) body = `<path d="${bandPath(points, data.map((row, i) => ({ x: xAt(i), y: yAt(base(row, k)) })))}" fill="#000" fill-opacity="0.3"/><path d="${linePath(points)}" stroke="#000" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`
      else if (kind === 'area') body = `<path d="${areaPath(points, yAt(Math.max(lo, 0)))}" fill="#000" fill-opacity="0.14"/><path d="${linePath(points)}" stroke="#000" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`
      else if (kind === 'line') body = `<path d="${linePath(points)}" stroke="#000" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>` + (n <= 24 ? points.map(p => p ? `<circle cx="${p.x}" cy="${p.y}" r="2.5" fill="#000"/>` : '').join('') : '')
      else body = points.map(p => p ? `<circle cx="${p.x}" cy="${p.y}" r="4" fill="#000" fill-opacity="0.85"/>` : '').join('')
      return { key, source: svgDoc(plotW, height, body) }
    })
    // xAt/yAt are pure functions of the values below.
  }, [kind, data, yKeys, plotW, height, lo, hi, stacked])
  const active = hover ?? (selected !== undefined && selected >= 0 && selected < n ? selected : null)
  const shown = active ?? n - 1
  const pick = (i: number) => { if (interactive && onSelect) dispatch(onSelect, [i]) }
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / X_LABEL))))
  return <div ref={ref} testId={`ui-${node.id}`} role="img" aria-label={`${kind} chart of ${yKeys.join(', ')} by ${xKey}`} style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}>
    <Readout data={data} xKey={xKey} yKeys={yKeys} index={shown} unit={unit} />
    <div style={{ display: 'flex', flexDirection: 'row', minWidth: 0 }}>
      <div style={{ position: 'relative', width: gutter, height, flexShrink: 0 }}>
        {ticks.map(v => <div key={v} style={{ position: 'absolute', left: 0, width: gutter - 8, top: yAt(v) - 8, height: 16, display: 'flex', flexDirection: 'row', justifyContent: 'flex-end' }}>
          <Label color={t.textTertiary} size={11} lineHeight={16} style={TABULAR}>{tickLabel(v)}</Label>
        </div>)}
      </div>
      <div style={{ position: 'relative', flexGrow: 1, flexBasis: 0, height, minWidth: 0, ...(onSelect && interactive ? { focusVisible: { outlineWidth: 2, outlineColor: t.link, outlineOffset: 2 } } : {}) }} onMouseLeave={() => setHover(null)}
        {...(onSelect && interactive ? { tabIndex: 0, onKeyDown: (e: { key?: string }) => {
          // ← and → move the selection one point, as a slider would.
          const step = e.key === 'right' ? 1 : e.key === 'left' ? -1 : 0
          if (step) pick(Math.max(0, Math.min(n - 1, (selected ?? n - 1) + step)))
        } } : {})}>
        {ticks.map(v => <div key={v} style={{ position: 'absolute', left: 0, right: 0, top: yAt(v), height: 1, backgroundColor: v === 0 ? ink(t, 0.16) : ink(t, 0.06) }} />)}
        {active !== null && kind !== 'bar' && <div style={{ position: 'absolute', top: 0, height, left: xAt(active) - 0.5, width: 1, backgroundColor: ink(t, 0.22) }} />}
        {kind === 'bar' ? <Bars data={data} yKeys={yKeys} band={band} yAt={yAt} zero={yAt(Math.max(lo, Math.min(0, hi)))} active={active} {...(stacked ? { stack: { top, base } } : {})} />
          : layers.map((layer, i) => <svg key={layer.key} source={layer.source} style={{ position: 'absolute', left: 0, top: 0, width: plotW, height, color: seriesColor(t, i), pointerEvents: 'none' }} />)}
        {active !== null && kind !== 'bar' && yKeys.map((key, i) => {
          const v = top(data[active], i)
          if (!Number.isFinite(v)) return null
          return <div key={key} style={{ position: 'absolute', left: xAt(active) - 6, top: yAt(v) - 6, width: 12, height: 12, borderRadius: 6, backgroundColor: alpha(seriesColor(t, i), 0.25), display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <div style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: seriesColor(t, i) }} />
          </div>
        })}
        {interactive && plotW > 0 && <div style={{ position: 'absolute', left: 0, top: 0, width: plotW, height, display: 'flex', flexDirection: 'row' }}>
          {data.map((_, i) => {
            // Hit areas meet halfway between neighbouring points.
            const left = i === 0 ? 0 : (xAt(i - 1) + xAt(i)) / 2, right = i === n - 1 ? plotW : (xAt(i) + xAt(i + 1)) / 2
            return <div key={i} testId={`ui-${node.id}-point-${i}`} onMouseEnter={() => setHover(i)} onClick={() => pick(i)}
              style={{ position: 'absolute', left, width: Math.max(1, right - left), top: 0, height, ...(onSelect ? { cursor: 'pointer' } : {}) }} />
          })}
        </div>}
      </div>
    </div>
    <div style={{ position: 'relative', height: 16, marginLeft: gutter, marginTop: -4 }}>
      {plotW > 0 && data.map((row, i) => i % labelEvery !== 0 && i !== n - 1 ? null : (i !== n - 1 && n - 1 - i < labelEvery * 0.6) ? null
        : <div key={i} style={{ position: 'absolute', top: 0, height: 16, width: X_LABEL, left: Math.max(0, Math.min(plotW - X_LABEL, xAt(i) - X_LABEL / 2)), display: 'flex', flexDirection: 'row', justifyContent: xAt(i) - X_LABEL / 2 < 0 ? 'flex-start' : xAt(i) + X_LABEL / 2 > plotW ? 'flex-end' : 'center' }}>
          <Label color={i === active ? t.text : t.textTertiary} size={11} lineHeight={16} truncate style={TABULAR}>{display(row[xKey])}</Label>
        </div>)}
    </div>
  </div>
}

type Stack = { top: (row: Row | undefined, k: number) => number; base: (row: Row | undefined, k: number) => number }
function Bars({ data, yKeys, band, yAt, zero, active, stack }: { data: Row[]; yKeys: string[]; band: number; yAt: (v: number) => number; zero: number; active: number | null; stack?: Stack }) {
  const t = useTheme()
  const side = yKeys.length > 1 && !stack
  const group = band * (side ? 0.72 : 0.58)
  const gap = side ? 2 : 0
  const bar = side ? Math.max(1, (group - gap * (yKeys.length - 1)) / yKeys.length) : Math.max(1, group)
  return <>{data.map((row, i) => yKeys.map((key, s) => {
    const v = stack ? stack.top(row, s) : value(row, key)
    if (!Number.isFinite(v) || (stack && !value(row, key))) return null
    // Stacked: each segment from the one below, a 2 px gap between them, only the top one rounded.
    const from = stack ? yAt(stack.base(row, s)) - (s > 0 ? 2 : 0) : zero
    const y = yAt(v), top = Math.min(y, from), h = Math.max(1, Math.abs(from - y))
    const last = !stack || yKeys.slice(s + 1).every(k => !value(row, k))
    const r = last ? Math.min(4, bar / 2, h) : 0
    const up = y <= zero
    return <div key={`${i}:${key}`} style={{ position: 'absolute', left: band * i + (band - group) / 2 + (side ? s * (bar + gap) : 0), width: bar, top, height: h,
      backgroundColor: seriesColor(t, s), opacity: active === null || active === i ? 1 : 0.4, pointerEvents: 'none',
      ...(up ? { borderTopLeftRadius: r, borderTopRightRadius: r } : { borderBottomLeftRadius: r, borderBottomRightRadius: r }) }} />
  }))}</>
}

function Pie({ node, data, xKey, yKeys, height, selected, onSelect, unit }: ChartProps) {
  const t = useTheme()
  const { dispatch, interactive } = useUi()
  const [hover, setHover] = useState<number | null>(null)
  const key = yKeys[0]!
  const values = data.map(row => Math.max(0, value(row, key) || 0))
  const total = values.reduce((a, b) => a + b, 0) || 1
  const size = Math.min(height, 200)
  const slices = useMemo(() => {
    let at = 0
    return values.slice(0, 8).map(v => {
      const start = at, end = at + (v / total) * Math.PI * 2
      at = end
      // A 2 px gap between neighbours, as between stacked fills.
      const gap = values.length > 1 ? 1 / (size / 2) : 0
      return svgDoc(size, size, `<path d="${arcPath(size / 2, size / 2, size / 2, size * 0.31, start + gap, Math.max(start + gap, end - gap))}" fill="#000"/>`)
    })
  }, [values.join(','), size])
  const active = hover ?? (selected !== undefined && selected >= 0 && selected < data.length ? selected : null)
  return <div testId={`ui-${node.id}`} role="img" aria-label={`Pie chart of ${key} by ${xKey}`} style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 20, flexWrap: 'wrap', minWidth: 0 }}>
    <div style={{ position: 'relative', width: size, height: size, flexShrink: 0 }}>
      {slices.map((source, i) => <svg key={i} source={source} style={{ position: 'absolute', left: 0, top: 0, width: size, height: size, color: seriesColor(t, i), opacity: active === null || active === i ? 1 : 0.35, pointerEvents: 'none' }} />)}
      <div style={{ position: 'absolute', left: 0, top: 0, width: size, height: size, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none' }}>
        {active !== null && <Label color={t.text} size={17} weight={600} style={TABULAR}>{`${Math.round((values[active]! / total) * 100)}%`}</Label>}
      </div>
    </div>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, flexBasis: 160, minWidth: 0 }} onMouseLeave={() => setHover(null)}>
      {data.slice(0, 8).map((row, i) => <div key={i} testId={`ui-${node.id}-slice-${i}`} onMouseEnter={() => setHover(i)} onClick={() => { if (interactive && onSelect) dispatch(onSelect, [i]) }}
        style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8, height: 26, paddingLeft: 6, paddingRight: 6, borderRadius: 6, backgroundColor: i === active ? ink(t, 0.05) : undefined, ...(onSelect ? { cursor: 'pointer' } : {}) }}>
        <div style={{ width: 8, height: 8, borderRadius: 4, flexShrink: 0, backgroundColor: seriesColor(t, i) }} />
        <Label color={t.text} size={13} truncate style={{ flexGrow: 1 }}>{display(row[xKey])}</Label>
        {unit !== '%' && <Label color={t.textSecondary} size={13} style={TABULAR}>{`${display(values[i])}${unit ? ` ${unit}` : ''}`}</Label>}
        <Label color={t.textTertiary} size={12} style={{ ...(TABULAR as object), width: 38, textAlign: 'right' }}>{`${Math.round((values[i]! / total) * 100)}%`}</Label>
      </div>)}
    </div>
  </div>
}
