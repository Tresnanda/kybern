// `Drawing`: a small SVG subset (Line, Rect, Circle, Path, Polyline, Label, Group) in its own units, scaled to the
// block's width. Colours are ink and tone words: `tone` strokes, `fill` fills, `width` is the stroke, `dash` dashes it.
//
// GPUI paints an SVG document as one colour, so the shapes are sorted into one document per colour they use, stacked in
// the same box (a document holds a shape's stroke, its fill, or both, in `#000` and tinted by the element). Text is not
// drawn by the SVG raster: `Label`s are native text placed at their transformed point. Strokes are given in screen
// pixels (default 2) whatever the scale.
import { memo, useMemo } from 'react'
import type { UiElement, UiNode } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { useTheme } from '../../ui.tsx'
import { UI_FONT } from './context.tsx'
import { apply, attr, IDENTITY, safePathData, safeTransform, svgDoc, transformMatrix, type Matrix } from './geometry.ts'
import { bool, num, oneOf, str, textOf } from './props.ts'
import { drawColor, INKS, textColor, type UiInk } from './tones.ts'
import { textWidth, useMeasuredWidth } from './width.tsx'

const SHAPES = new Set(['Line', 'Rect', 'Circle', 'Path', 'Polyline', 'Polygon', 'Ellipse'])

/** The colour layers a drawing needs, each as an SVG body in the drawing's units, plus its labels. */
export function drawingLayers(children: readonly UiNode[], scale: number): { layers: Map<string, string>; labels: PlacedLabel[] } {
  const layers = new Map<string, string>()
  const labels: PlacedLabel[] = []
  const add = (ink: UiInk, element: string) => layers.set(ink, (layers.get(ink) ?? '') + element)
  const walk = (nodes: readonly UiNode[], matrix: Matrix, wrap: (s: string) => string) => {
    for (const node of nodes) {
      if (node.kind !== 'element') continue
      if (node.type === 'Group') {
        const transform = safeTransform(str(node.props, 'transform', ''))
        walk(node.children, transformMatrix(matrix, transform), s => wrap(transform ? `<g transform="${transform}">${s}</g>` : s))
        continue
      }
      if (node.type === 'Label' || node.type === 'Text') {
        const at = apply(matrix, { x: num(node.props, 'x', 0), y: num(node.props, 'y', 0) })
        labels.push({ id: node.id, x: at.x, y: at.y, text: textOf(node.children).trim() || str(node.props, 'text', ''),
          anchor: oneOf(node.props, 'anchor', ['start', 'middle', 'end'], 'start'), ink: oneOf<UiInk>(node.props, 'tone', INKS, 'ink'),
          size: oneOf(node.props, 'size', ['sm', 'md', 'lg'], 'sm'), weight: 400 })
        continue
      }
      if (!SHAPES.has(node.type)) { walk(node.children, matrix, wrap); continue }
      const geometry = shapeGeometry(node, matrix === IDENTITY ? v => (Math.floor(v * scale) + 0.5) / scale : undefined)
      if (!geometry) continue
      const open = node.type === 'Line'
      const fill = node.props.fill === undefined || node.props.fill === 'none' || open ? null : oneOf<UiInk>(node.props, 'fill', INKS, 'ink')
      const tone = oneOf<UiInk>(node.props, 'tone', INKS, 'ink')
      // `tone` is the stroke. A filled shape left on the default ink has no edge: `<Circle fill="warning" />` is a dot.
      const stroke = fill && tone === 'ink' ? null : tone
      // `width` is the stroke in screen points (Rect's `width` is its size, so its edge keeps the default).
      const points = node.type === 'Rect' ? 1 : num(node.props, 'width', 1)
      // A line left at the default is a hairline, like a chart's grid; one the agent thickens is thick.
      const width = (points <= 1 ? 1 : points * 1.5) / scale
      const dash = bool(node.props, 'dash') ? ` stroke-dasharray="${6 / scale} ${4 / scale}"` : ''
      if (fill) add(fill, wrap(`<${geometry} fill="#000"/>`))
      if (stroke && points > 0) add(stroke, wrap(`<${geometry} fill="none" stroke="#000" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"${dash}/>`))
    }
  }
  walk(children, IDENTITY, s => s)
  return { layers, labels }
}

/** `snap`: an upright or level line stands on whole pixels, or a hairline smears over two. */
function shapeGeometry(node: UiElement, snap: (v: number) => number = v => v): string | null {
  const n = (key: string, fallback = 0) => num(node.props, key, fallback)
  switch (node.type) {
    case 'Line': {
      const x = n('x1') === n('x2') ? snap : (v: number) => v, y = n('y1') === n('y2') ? snap : (v: number) => v
      return `line x1="${x(n('x1'))}" y1="${y(n('y1'))}" x2="${x(n('x2'))}" y2="${y(n('y2'))}"`
    }
    case 'Rect': return `rect x="${n('x')}" y="${n('y')}" width="${Math.max(0, n('width'))}" height="${Math.max(0, n('height'))}" rx="${Math.max(0, n('rx', n('radius')))}"`
    case 'Circle': return `circle cx="${n('cx', n('x'))}" cy="${n('cy', n('y'))}" r="${Math.max(0, n('r', 4))}"`
    case 'Ellipse': return `ellipse cx="${n('cx')}" cy="${n('cy')}" rx="${Math.max(0, n('rx'))}" ry="${Math.max(0, n('ry'))}"`
    case 'Path': { const d = safePathData(str(node.props, 'd', '')); return d ? `path d="${attr(d)}"` : null }
    case 'Polyline': case 'Polygon': {
      const raw = node.props.points
      const points = Array.isArray(raw) ? raw.flatMap(p => Array.isArray(p) && p.length >= 2 && typeof p[0] === 'number' && typeof p[1] === 'number' ? [`${p[0]},${p[1]}`] : []).join(' ')
        : typeof raw === 'string' && /^[\d.,\s\-eE]*$/.test(raw) ? raw : ''
      return points ? `${node.type === 'Polygon' ? 'polygon' : 'polyline'} points="${points}"` : null
    }
    default: return null
  }
}

type PlacedLabel = { id: string; x: number; y: number; text: string; anchor: 'start' | 'middle' | 'end'; ink: UiInk; size: 'sm' | 'md' | 'lg'; weight: number }
const LABEL_SIZE = { sm: 12, md: 13, lg: 16 } as const
const LABEL_BOX = 240

/** As wide as the block when it is a strip, never taller than `TALL`: a dial says what it has to say in 220 points. One
 *  that would stop just short of the block's edges fills it: nearly aligned reads as a mistake. */
const TALL = 220, MOST = 3
export function drawingScale(width: number, units: { width: number; height: number }) {
  const fill = width / units.width, scale = Math.min(fill, TALL / units.height, MOST)
  return Math.max(0.05, scale > fill * 0.75 ? Math.min(fill, MOST) : scale)
}

export const Drawing = memo(function Drawing({ node }: { node: UiElement }) {
  const t = useTheme()
  const [ref, box] = useMeasuredWidth()
  const units = { width: Math.max(1, num(node.props, 'width', 320)), height: Math.max(1, num(node.props, 'height', 200)) }
  const scale = box > 0 ? drawingScale(box, units) : 1
  const w = units.width * scale, h = units.height * scale
  const { layers, labels } = useMemo(() => drawingLayers(node.children, scale), [node.children, scale])
  const viewBox = `0 0 ${units.width} ${units.height}`
  return <div ref={ref} testId={`ui-${node.id}`} role="img" aria-label={str(node.props, 'label') ?? str(node.props, 'alt', 'Drawing')} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, alignItems: 'center' }}>
    {box > 0 && <div style={{ position: 'relative', width: w, height: h }}>
      {[...layers].map(([key, body]) => {
        const ink = key as UiInk
        return <svg key={key} source={svgDoc(w, h, body, viewBox)} style={{ position: 'absolute', left: 0, top: 0, width: w, height: h, color: drawColor(t, ink), pointerEvents: 'none' }} />
      })}
      {labels.map(label => {
        const size = LABEL_SIZE[label.size], line = Math.round(size * 1.35)
        // A label keeps inside the drawing's box, so the first and the last hour of an axis are read whole.
        const wide = Math.min(w, textWidth(label.text, size))
        const x = label.anchor === 'middle' ? Math.min(w - wide / 2, Math.max(wide / 2, label.x * scale)) : label.x * scale, y = label.y * scale
        const left = label.anchor === 'start' ? x : label.anchor === 'middle' ? x - LABEL_BOX / 2 : x - LABEL_BOX
        return <div key={label.id} style={{ position: 'absolute', left, top: y - line * 0.76, width: LABEL_BOX, height: line, display: 'flex', flexDirection: 'row', justifyContent: label.anchor === 'start' ? 'flex-start' : label.anchor === 'middle' ? 'center' : 'flex-end', pointerEvents: 'none' }}>
          <text style={{ color: textColor(t, label.ink), fontSize: size, lineHeight: line, fontWeight: label.size === 'lg' ? 600 : label.weight, fontFamily: UI_FONT, whiteSpace: 'nowrap' }}>{label.text}</text>
        </div>
      })}
    </div>}
  </div>
})

/** Shapes outside a `Drawing` draw nothing (they have no units to live in). */
export const Shape = () => null
