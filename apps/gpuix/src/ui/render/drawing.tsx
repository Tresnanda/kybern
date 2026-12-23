// `Drawing`: a small SVG subset (Line, Rect, Circle, Path, Polyline, Label, Group) in its own units, scaled to the
// block's width. Colours are ink and tone words: `tone` strokes, `fill` fills, `width` is the stroke, `dash` dashes it.
//
// GPUI paints an SVG document as one colour, so the shapes are sorted into one document per colour they use, stacked in
// the same box (a document holds a shape's stroke, its fill, or both, in `#000` and tinted by the element). Text is not
// drawn by the SVG raster: `Label`s are native text placed at their transformed point. Strokes are given in screen
// pixels (default 2) whatever the scale.
import { memo, useMemo, useRef } from 'react'
import type { UiElement, UiNode } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { drawingLimit, UI_DRAW } from '../../../../../packages/kybern-client/src/ui/draw.ts'
import { ink as alphaInk, useTheme } from '../../ui.tsx'
import { UI_FONT } from './context.tsx'
import { cutScale, fitDrawing, labelSize, settleLabel } from './fit.ts'
import { apply, attr, IDENTITY, safePathData, safeTransform, svgDoc, transformMatrix, type Matrix } from './geometry.ts'
import { bool, num, oneOf, str, textOf } from './props.ts'
import { drawColor, INKS, textColor, type UiInk } from './tones.ts'
import { SURFACE, surfaceFill, useInset, WELL_RADIUS } from './surface.tsx'
import { textWidth, useMeasuredWidth } from './width.tsx'

const SHAPES = new Set(['Line', 'Rect', 'Circle', 'Path', 'Polyline', 'Polygon', 'Ellipse'])

/** The colour layers a drawing needs, each as an SVG body in the drawing's units, plus its labels. `size`: its longer side. */
/** The faint body of a closed shape that names no fill: an outline alone reads as a wireframe. */
export const BODY = 'body'

export function drawingLayers(children: readonly UiNode[], scale: number, size = 320): { layers: Map<string, string>; labels: PlacedLabel[]; boxes: LabelBox[] } {
  const layers = new Map<string, string>()
  const labels: PlacedLabel[] = [], boxes: LabelBox[] = []
  layers.set(BODY, '')
  const add = (ink: UiInk | typeof BODY, element: string) => layers.set(ink, (layers.get(ink) ?? '') + element)
  const walk = (nodes: readonly UiNode[], matrix: Matrix, wrap: (s: string) => string) => {
    // Coordinates stop where nothing can be seen any more; a group moved out of sight draws nothing.
    const limit = drawingLimit(size, Math.max(Math.hypot(matrix[0], matrix[1]), Math.hypot(matrix[2], matrix[3])))
    if (!matrix.every(Number.isFinite) || Math.max(Math.abs(matrix[4]), Math.abs(matrix[5])) > 2 * drawingLimit(size)) return
    for (const node of nodes) {
      if (node.kind !== 'element') continue
      if (node.type === 'Group') {
        const transform = safeTransform(str(node.props, 'transform', ''))
        walk(node.children, transformMatrix(matrix, transform), s => wrap(transform ? `<g transform="${transform}">${s}</g>` : s))
        continue
      }
      if (node.type === 'Label' || node.type === 'Text') {
        const at = apply(matrix, { x: within(num(node.props, 'x', 0), limit), y: within(num(node.props, 'y', 0), limit) })
        labels.push({ id: node.id, x: at.x, y: at.y, text: textOf(node.children).trim() || str(node.props, 'text', ''),
          anchor: oneOf(node.props, 'anchor', ['start', 'middle', 'end'], 'start'), ink: oneOf<UiInk>(node.props, 'tone', INKS, 'ink'),
          size: oneOf(node.props, 'size', ['sm', 'md', 'lg'], 'sm'), weight: 400 })
        continue
      }
      if (!SHAPES.has(node.type)) { walk(node.children, matrix, wrap); continue }
      const shape = shapeGeometry(node, limit, matrix === IDENTITY ? v => (Math.floor(v * scale) + 0.5) / scale : undefined)
      if (!shape) continue
      const { geometry } = shape
      if (node.type === 'Rect' && boxes.length < MOST_BOXES && matrix[1] === 0 && matrix[2] === 0 && matrix[0] > 0 && matrix[3] > 0) {
        const from = apply(matrix, { x: num(node.props, 'x', 0), y: num(node.props, 'y', 0) }), wide = num(node.props, 'width', 0) * matrix[0], tall = num(node.props, 'height', 0) * matrix[3]
        if (wide > 0 && tall > 0) boxes.push({ x: from.x, y: from.y, width: wide, height: tall })
      }
      const open = node.type === 'Line'
      const fill = node.props.fill === undefined || node.props.fill === 'none' || open ? null : oneOf<UiInk>(node.props, 'fill', INKS, 'ink')
      const tone = oneOf<UiInk>(node.props, 'tone', INKS, 'ink')
      // `tone` is the stroke. A filled shape left on the default ink has no edge: `<Circle fill="warning" />` is a dot.
      const stroke = fill && tone === 'ink' ? null : tone
      // `width` is the stroke in screen points (Rect's `width` is its size, so its edge keeps the default).
      const points = node.type === 'Rect' ? 1 : num(node.props, 'width', 1)
      // A line left at the default is a hairline, like a chart's grid; one the agent thickens is thick.
      const width = (points <= 1 ? (open ? 1 : 1.5) : points * 1.5) / scale
      const dash = bool(node.props, 'dash') && shape.length <= limit * UI_DRAW.drawingReach ? ` stroke-dasharray="${6 / scale} ${4 / scale}"` : ''
      if (!fill && tone === 'ink' && (node.type === 'Rect' || node.type === 'Circle')) add(BODY, wrap(`<${geometry} fill="#000"/>`))
      if (fill) add(fill, wrap(`<${geometry} fill="#000"/>`))
      if (stroke && points > 0) add(stroke, wrap(`<${geometry} fill="none" stroke="#000" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"${dash}/>`))
    }
  }
  walk(children, IDENTITY, s => s)
  if (!layers.get(BODY)) layers.delete(BODY)
  return { layers, labels, boxes }
}

const within = (v: number, limit: number) => Math.min(limit, Math.max(-limit, v))
const NUMBER = /-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi
/** Path data or a list of points with the numbers past `limit` brought back to it; the rest stays as written. */
const withinAll = (text: string, limit: number) => text.replace(NUMBER, n => (Math.abs(Number(n)) <= limit ? n : ` ${within(Number(n), limit)}`))
/** About how long the outline is: steps between coordinates, two apart, and a relative command's numbers as they are. */
function pathLength(d: string): number {
  let length = 0
  for (const [, command, args] of d.matchAll(/([a-z])([^a-df-z]*)/gi)) {
    const numbers = (args!.match(NUMBER) ?? []).map(Number)
    numbers.forEach((n, i) => { length += Math.abs(command === command!.toLowerCase() ? n : n - (numbers[i - 2] ?? 0)) })
  }
  return length
}

/** A shape's element, its coordinates kept within `limit`, and about how long its outline is. `snap`: an upright or level
 *  line stands on whole pixels, or a hairline smears over two. */
function shapeGeometry(node: UiElement, limit: number, snap: (v: number) => number = v => v): { geometry: string; length: number } | null {
  // resvg stores f32 coordinates. Ignore smaller changes in the mask key, but snap lines at full precision first.
  const coordinate = (value: number) => within(Math.fround(value), limit)
  const n = (key: string, fallback = 0) => coordinate(num(node.props, key, fallback))
  const size = (key: string, fallback = 0) => Math.max(0, n(key, fallback))
  switch (node.type) {
    case 'Line': {
      const at = (key: string) => within(num(node.props, key, 0), limit)
      const x1 = at('x1'), x2 = at('x2'), y1 = at('y1'), y2 = at('y2')
      const x = x1 === x2 ? snap : coordinate, y = y1 === y2 ? snap : coordinate
      return { geometry: `line x1="${x(x1)}" y1="${y(y1)}" x2="${x(x2)}" y2="${y(y2)}"`, length: Math.hypot(x2 - x1, y2 - y1) }
    }
    case 'Rect': return { geometry: `rect x="${n('x')}" y="${n('y')}" width="${size('width')}" height="${size('height')}" rx="${size('rx', n('radius'))}"`, length: 2 * (size('width') + size('height')) }
    case 'Circle': return { geometry: `circle cx="${n('cx', n('x'))}" cy="${n('cy', n('y'))}" r="${size('r', 4)}"`, length: 2 * Math.PI * size('r', 4) }
    case 'Ellipse': return { geometry: `ellipse cx="${n('cx')}" cy="${n('cy')}" rx="${size('rx')}" ry="${size('ry')}"`, length: 2 * Math.PI * Math.max(size('rx'), size('ry')) }
    case 'Path': {
      const d = safePathData(str(node.props, 'd', ''))
      if (!d) return null
      const kept = withinAll(d, limit)
      return { geometry: `path d="${attr(kept)}"`, length: pathLength(kept) }
    }
    case 'Polyline': case 'Polygon': {
      const raw = node.props.points
      const points = Array.isArray(raw) ? raw.flatMap(p => Array.isArray(p) && p.length >= 2 && typeof p[0] === 'number' && typeof p[1] === 'number' ? [`${coordinate(p[0])},${coordinate(p[1])}`] : []).join(' ')
        : typeof raw === 'string' && /^[\d.,\s\-eE]*$/.test(raw) ? withinAll(raw, limit) : ''
      return points ? { geometry: `${node.type === 'Polygon' ? 'polygon' : 'polyline'} points="${points}"`, length: pathLength(`M${points}`) } : null
    }
    default: return null
  }
}

type PlacedLabel = { id: string; x: number; y: number; text: string; anchor: 'start' | 'middle' | 'end'; ink: UiInk; size: 'sm' | 'md' | 'lg'; weight: number }
const LABEL_SIZE = { sm: 12, md: 13, lg: 16 } as const
/** A rectangle that may hold a label, in the drawing's units. Past these many nobody writes in each. */
interface LabelBox { x: number; y: number; width: number; height: number }
const MOST_BOXES = 200, MOST_SETTLED = 200
/** The size of the smallest label, 0 for none. */
const smallestLabel = (nodes: readonly UiNode[]): number => nodes.reduce((least, node) => {
  if (node.kind !== 'element') return least
  const own = node.type === 'Label' || node.type === 'Text' ? LABEL_SIZE[oneOf(node.props, 'size', ['sm', 'md', 'lg'], 'sm')] : smallestLabel(node.children)
  return own && (!least || own < least) ? own : least
}, 0)

/** As wide as the block when it is a strip, never taller than `TALL`: a dial says what it has to say in 220 points. One
 *  that would stop just short of the block's edges fills it: nearly aligned reads as a mistake. */
const TALL = 220, MOST = 3
/** One with labels may be this tall, up to its own size: a sketch shrunk to be short is read with a squint. */
const TALL_LABELLED = 320
/** Units a side past which even the smallest scale would raster a picture larger than the window. */
const MOST_UNITS = 20_000
export function drawingScale(width: number, units: { width: number; height: number }, labelled = false) {
  const fill = width / units.width, scale = Math.min(fill, Math.max(TALL / units.height, labelled ? Math.min(1, TALL_LABELLED / units.height) : 0), MOST)
  return Math.max(0.05, scale > fill * 0.75 ? Math.min(fill, MOST) : scale)
}

export const Drawing = memo(function Drawing({ node }: { node: UiElement }) {
  const t = useTheme()
  const [ref, box] = useMeasuredWidth()
  const units = { width: Math.min(MOST_UNITS, Math.max(1, num(node.props, 'width', 320))), height: Math.min(MOST_UNITS, Math.max(1, num(node.props, 'height', 200))) }
  // A drawing stands on a stage of its own, so its thin lines have a ground; a small one, on a smaller stage.
  const inset = useInset()
  const smallest = useMemo(() => smallestLabel(node.children), [node.children])
  const pad = box > 0 && box < 320 ? 12 : 20, room = Math.max(1, box - pad * 2)
  // Its labels shrink with it to the least that is read; narrower still, it keeps that size and pans.
  const { scale: fitted, pans } = box > 0 ? fitDrawing(drawingScale(room, units, smallest > 0), smallest) : { scale: 1, pans: false }
  // Decided once for a width: its shapes may move, and the drawing must not breathe with them.
  const cut = useRef({ key: '', scale: 1 }), key = `${box} ${fitted} ${node.open ? node.children.length : ''}`
  if (pans && cut.current.key !== key) {
    const { labels, boxes } = drawingLayers(node.children, fitted, Math.max(units.width, units.height))
    cut.current = { key, scale: cutScale(fitted, box - pad, [...boxes.map(b => ({ from: b.x, to: b.x + b.width })), ...labels.map(l => { const wide = textWidth(l.text, LABEL_SIZE[l.size]), from = l.x - (l.anchor === 'start' ? 0 : l.anchor === 'middle' ? wide / 2 : wide); return { from, to: from + wide } })]) }
  }
  const scale = pans ? cut.current.scale : fitted
  const w = units.width * scale, h = units.height * scale
  const { layers, labels, boxes } = useMemo(() => drawingLayers(node.children, scale, Math.max(units.width, units.height)), [node.children, scale, units.width, units.height])
  const viewBox = `0 0 ${units.width} ${units.height}`
  const canvas = box > 0 && <div style={{ position: 'relative', width: w, height: h, flexShrink: 0 }}>
    {[...layers].map(([key, body]) => {
      const color = key === BODY ? alphaInk(t, t.variant === 'dark' ? 0.08 : 0.05) : drawColor(t, key as UiInk)
      return <svg key={key} source={svgDoc(w, h, body, viewBox)} style={{ position: 'absolute', left: 0, top: 0, width: w, height: h, color, pointerEvents: 'none' }} />
    })}
    {labels.map((label, i) => {
      const size = labelSize(LABEL_SIZE[label.size], scale), line = Math.round(size * 1.35), weight = label.size === 'lg' ? 600 : label.weight
      const wide = Math.ceil(textWidth(label.text, size, weight) * 1.02)
      const at = label.x * scale - (label.anchor === 'start' ? 0 : label.anchor === 'middle' ? wide / 2 : wide)
      // The smallest rectangle around the words is the one they belong to.
      const middle = label.y - (size * 0.35) / scale
      const holder = i < MOST_SETTLED ? boxes.reduce<LabelBox | undefined>((best, b) => (label.x >= b.x && label.x <= b.x + b.width && middle >= b.y && middle <= b.y + b.height && (!best || b.width * b.height < best.width * best.height) ? b : best), undefined) : undefined
      const left = settleLabel(at, wide, w, holder && { from: holder.x * scale, to: (holder.x + holder.width) * scale })
      return <div key={label.id} style={{ position: 'absolute', left, top: label.y * scale - line * 0.76, width: wide + 4, height: line, display: 'flex', flexDirection: 'row', justifyContent: label.anchor === 'start' ? 'flex-start' : label.anchor === 'middle' ? 'center' : 'flex-end', pointerEvents: 'none', ...(label.anchor === 'middle' ? { marginLeft: -2 } : label.anchor === 'end' ? { marginLeft: -4 } : {}) }}>
        <text style={{ color: textColor(t, label.ink), fontSize: size, lineHeight: line, fontWeight: weight, fontFamily: UI_FONT, whiteSpace: 'nowrap' }}>{label.text}</text>
      </div>
    })}
  </div>
  return <div ref={ref} testId={`ui-${node.id}`} role="img" aria-label={str(node.props, 'label') ?? str(node.props, 'alt', 'Drawing')} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, justifyContent: 'center', minWidth: 0, alignItems: pans ? 'stretch' : 'center', paddingTop: pad, paddingBottom: pad, borderRadius: inset ? WELL_RADIUS : SURFACE.radius, overflow: 'hidden', backgroundColor: surfaceFill(t), ...(t.contrast ? { borderWidth: 1, borderColor: t.border } : {}) }}>
    {/* It runs under the stage's edge, so it is seen to go on. */}
    {pans ? <div testId={`ui-${node.id}-pan`} style={{ display: 'flex', flexDirection: 'row', overflowX: 'scroll', minWidth: 0, paddingLeft: pad, paddingRight: pad }}>{canvas}</div> : canvas}
  </div>
})

/** Shapes outside a `Drawing` draw nothing (they have no units to live in). */
export const Shape = () => null
