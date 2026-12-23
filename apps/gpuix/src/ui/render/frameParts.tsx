// What stands on a `Frame`'s canvas, drawn with the style its author wrote. The rules (what a style may say, in canvas px) are the
// shared `frame.ts`; here each length is multiplied by the canvas's scale and handed to GPUIX, so a canvas is one picture at any
// size and never lays itself out anew because the chat is narrow. Text is set at its scaled size, not stretched, so it stays sharp.
//
//   FrameNode                 one node: memoised on the node and the text style handed down, so a tap redraws what changed
//   ├─ Box                    a flex box; its gradients are boxes under its children
//   ├─ Words                  text, and runs of it in more than one style
//   └─ Icon, Picture, Photo   a catalog icon, an inline `svg` (one mask per colour), an image
import { createContext, memo, useContext, useMemo, useState, type ReactNode } from 'react'
import type { StyleDesc } from '@gpuix/react'
import type { UiElement, UiNode } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { colorText } from '../../../../../packages/kybern-client/src/ui/frameColor.ts'
import { FRAME_INK, frameInk, frameRows, frameSize, frameStyle, groundOf, inkLine, inkText, innerSize, rowWidths, paintOrder, scaleBox, trackWidths, type FrameInk, type FrameLayer, type FrameSize, type FrameStop, type FrameStyle } from '../../../../../packages/kybern-client/src/ui/frame.ts'
import { uiPicture } from '../../../../../packages/kybern-client/src/ui/gallery.ts'
import type { FrameInkLayer } from '../../../../../packages/kybern-client/src/ui/frameParts.ts'
import { cachedMarkdownTheme } from '../../transcript/kit.tsx'
import { useImageFiles } from '../../transcript/imageFiles.ts'
import { FONT_MONO } from '../../theme.ts'
import { useTheme } from '../../ui.tsx'
import { UI_FONT, useUi } from './context.tsx'
import { svgDoc } from './geometry.ts'
import { UiNodeView } from './Node.tsx'
import { usePictures } from './pictures.ts'
import { handler, str } from './props.ts'
import { iconSource } from './text.tsx'
import { Available, textWidth } from './width.tsx'

export interface CanvasContext {
  /** Screen px for one canvas px. */
  k: number
  /** In the viewer: what scrolls, scrolls. In the reply a canvas is still, so a wheel over it moves the conversation. */
  opened: boolean
  /** A control on the canvas took the click, which then does not open it. */
  took(): void
}
export const Canvas = createContext<CanvasContext>({ k: 1, opened: false, took() {} })

const SERIF = process.platform === 'darwin' ? 'New York' : process.platform === 'win32' ? 'Georgia' : 'Noto Serif'
const FAMILY = { sans: UI_FONT, mono: FONT_MONO, serif: SERIF } as const

interface Place { ink: FrameInk; /** The room inside the parent, in canvas px. */ room: FrameSize; /** The parent sets its children side by side. */ row?: boolean; /** The parent does not stretch them. */ fit?: boolean; /** The parent is a CSS flex box, whose children shrink. */ flex?: boolean; /** The canvas's only box: it reaches the bottom edge. */ fills?: boolean; /** The width its row gives it, where that is known. */ given?: number }

const elementStyle = (node: UiNode): FrameStyle | null => (node.kind === 'element' ? frameStyle(node.props.style) : null)
const elementType = (node: UiNode) => (node.kind === 'element' ? node.type : null)
const isInline = (node: UiNode) => node.kind === 'text' || (node.kind === 'element' && node.props.inline === true)
const blank = (node: UiNode) => node.kind === 'text' && !node.text.trim()

type Item = { key: string; style: FrameStyle | null; nodes: readonly UiNode[]; run: boolean }
/** A box's children: neighbouring words are one line of text, unless the box sets each beside the next. */
function itemsOf(nodes: readonly UiNode[], apart: boolean): Item[] {
  const out: Item[] = []
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!
    if (blank(node)) continue
    let to = i + 1
    if (!apart && isInline(node)) {
      while (to < nodes.length && (isInline(nodes[to]!) || (nodes[to]!.kind === 'element' && (nodes[to] as UiElement).type === 'FrameText' && nodes.slice(i, to + 2).some(n => n.kind === 'text' && !blank(n))))) to++
      while (blank(nodes[to - 1]!)) to--
    }
    const part = nodes.slice(i, to)
    const run = part.length > 1 || node.kind === 'text'
    out.push({ key: node.id, style: run ? null : elementStyle(node), nodes: part, run })
    i = to - 1
  }
  return out
}

export function FrameChildren({ nodes, style, ink, inner, fills }: { nodes: readonly UiNode[]; style: FrameStyle; ink: FrameInk; inner: FrameSize; fills?: boolean }) {
  const { k } = useContext(Canvas)
  const items = useMemo(() => paintOrder(itemsOf(nodes, style.row || !!style.columns), item => item.style), [nodes, style])
  if (style.columns) return <GridRows items={items} style={style} ink={ink} inner={inner} k={k} />
  // Words of different sizes side by side on one baseline: the native row lines up boxes, whose lines stand at different depths.
  const lows = style.row && style.box.alignItems === 'baseline' ? items.map(item => (item.run ? baseline(ink) : elementType(item.nodes[0]!) === 'FrameText' ? baseline(frameInk(ink, item.style!)) + Number(item.style!.box.paddingTop ?? 0) : 0)) : []
  const low = lows.length ? Math.max(...lows) : 0
  if (low) return <>{items.map((item, i) => <div key={item.key} style={{ display: 'flex', flexDirection: 'column', alignSelf: 'flex-start', minWidth: 0, ...(lows[i] ? { marginTop: (low - lows[i]!) * k } : {}), ...(item.style?.box.flexGrow ? { flexGrow: Number(item.style.box.flexGrow), flexBasis: 0 } : { flexShrink: 0 }) }}><Child item={item} place={{ ink, room: { loose: inner.width ?? inner.loose ?? inner.under ?? 390 } }} /></div>)}</>
  const place: Place = { ink, room: inner, row: style.row, flex: style.flex, fit: !style.row && (style.box.alignItems ?? 'stretch') !== 'stretch', ...(fills ? { fills } : {}) }
  const flows = style.row && !style.box.flexWrap ? items.filter(item => item.style?.box.position !== 'absolute') : []
  const widths = rowWidths(flows.map(item => item.style), inner.width, Number(style.box.columnGap ?? 0))
  return <>{items.map(item => { const at = widths ? flows.indexOf(item) : -1; return <Child key={item.key} item={item} place={at < 0 ? place : { ...place, given: widths![at] }} /> })}</>
}

function Child({ item, place }: { item: Item; place: Place }) {
  const push = item.style?.push
  const drawn = item.run ? <Run nodes={item.nodes} {...place} /> : <FrameNode node={item.nodes[0]!} {...place} />
  if (!push || item.style!.box.position === 'absolute') return drawn
  // A margin of `auto` takes the room that is left.
  const [before, after] = place.row ? [push.left, push.right] : [push.top, push.bottom]
  return <>{before && <div style={{ flexGrow: 1 }} />}{drawn}{after && <div style={{ flexGrow: 1 }} />}</>
}

function GridRows({ items, style, ink, inner, k }: { items: readonly Item[]; style: FrameStyle; ink: FrameInk; inner: FrameSize; k: number }) {
  const gap = Number(style.box.columnGap ?? 0)
  const flows = items.filter(i => i.style?.box.position !== 'absolute'), floats = items.filter(i => i.style?.box.position === 'absolute')
  const { tracks, rows } = frameRows(style.columns!, flows.map(item => ({ item, span: item.style?.span ?? 1 })), inner.width, gap)
  const widths = trackWidths(tracks, inner.width, gap)
  const align = String(style.box.alignItems ?? 'stretch')
  return <>
    {rows.map((row, r) => <div key={row[0]!.item.key} style={{ display: 'flex', flexDirection: 'row', columnGap: gap * k, alignItems: align, ...(inner.height !== undefined && rows.length === 1 ? { flexGrow: 1 } : {}), flexShrink: 0 }}>
      {row.map(({ item, from, span }) => {
        const mine = tracks.slice(from, from + span), wide = widths && widths.slice(from, from + span).reduce((a, b) => a + b, gap * (span - 1))
        const fr = mine.reduce((sum, t) => sum + ('fr' in t ? t.fr : 0), 0)
        const cell: StyleDesc = wide !== null ? { width: wide * k, flexShrink: 0 } : mine.some(t => 'auto' in t) ? { flexShrink: 0 } : 'px' in mine[0]! ? { width: mine[0]!.px * k, flexShrink: 0 } : { flexGrow: fr || 1, flexShrink: 1, flexBasis: 0 }
        return <div key={item.key} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, ...cell, ...(style.box.justifyContent === 'center' ? { alignItems: 'center' } : {}) }}>
          <Child item={item} place={{ ink, room: wide !== null ? { width: wide } : {}, row: false, flex: align === 'stretch', fit: style.box.justifyContent === 'center' }} />
        </div>
      })}
      {/* An unfinished last row keeps its columns. */}
      {!widths && r === rows.length - 1 && tracks.slice(row.reduce((sum, c) => sum + c.span, 0)).map((t, i) => <div key={`rest-${i}`} style={'fr' in t ? { flexGrow: t.fr, flexBasis: 0 } : { width: 'px' in t ? t.px * k : 0 }} />)}
    </div>)}
    {floats.map(item => <Child key={item.key} item={item} place={{ ink, room: inner }} />)}
  </>
}

export const FrameNode = memo(function FrameNode({ node, ...place }: { node: UiNode } & Place) {
  const { k } = useContext(Canvas)
  if (node.kind === 'text') return <Run nodes={[node]} {...place} />
  if (node.kind === 'error') return <UiNodeView node={node} />
  const style = frameStyle(node.props.style)
  if (style.box.display === 'none') return null
  let drawn: ReactNode
  switch (node.type) {
    case 'FrameBox': drawn = <Box node={node} style={style} {...place} />; break
    case 'FrameText': drawn = <Words node={node} style={style} {...place} />; break
    case 'FrameIcon': drawn = <Mark node={node} style={style} {...place} />; break
    case 'FrameSvg': drawn = <Picture node={node} style={style} {...place} />; break
    case 'FrameImage': drawn = <Photo node={node} style={style} {...place} />; break
    // A catalog part (a chart, a slider) keeps its own look and size.
    default: return <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, ...(place.row ? { flexGrow: 1, flexBasis: 0 } : {}) }}><Available width={(place.room.width ?? 320) * k}><UiNodeView node={node} /></Available></div>
  }
  return style.place ? <Placed at={style.place} box={style.box} k={k}>{drawn}</Placed> : drawn
}, (a, b) => a.node === b.node && a.ink === b.ink && a.row === b.row && a.flex === b.flex && a.fit === b.fit && a.fills === b.fills && a.given === b.given
  && a.room.width === b.room.width && a.room.height === b.room.height && a.room.loose === b.room.loose && a.room.under === b.room.under)

/** An absolute box with an offset that is a share of its parent. GPUIX places by px only: a layer over the parent holds spacers, a
 *  share or px, and the box after them. */
function Placed({ at, box, k, children }: { at: NonNullable<FrameStyle['place']>; box: FrameStyle['box']; k: number; children: ReactNode }) {
  const px = (key: string) => (typeof box[key] === 'number' ? Number(box[key]) * k : undefined)
  const axis = (start: 'left' | 'top', end: 'right' | 'bottom', middle: boolean | undefined) => {
    const from = at[start] ?? px(start), to = at[end] ?? px(end)
    // `left: 50%` with `translateX(-50%)` is the middle.
    return middle && at[start] === '50%' ? { justify: 'center' } : from !== undefined || to === undefined ? { justify: 'flex-start', space: from } : { justify: 'flex-end', space: to }
  }
  const x = axis('left', 'right', at.middleX), y = axis('top', 'bottom', at.middleY)
  const across = x.space ? <div style={{ width: x.space, flexShrink: 0 }} /> : null, down = y.space ? <div style={{ height: y.space, flexShrink: 0 }} /> : null
  return <div style={{ ...COVER, display: 'flex', flexDirection: 'column', justifyContent: y.justify }}>
    {y.justify === 'flex-start' && down}
    <div style={{ display: 'flex', flexDirection: 'row', justifyContent: x.justify, flexShrink: 0, ...(typeof box.height === 'string' ? { height: box.height } : {}) }}>
      {x.justify === 'flex-start' && across}{children}{x.justify === 'flex-end' && across}
    </div>
    {y.justify === 'flex-end' && down}
  </div>
}

// ---- Boxes ---------------------------------------------------------------------------------------------------------------

const CORNERS = ['borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomLeftRadius', 'borderBottomRightRadius'] as const
const corners = (box: Record<string, number | string>, less = 0): StyleDesc => Object.fromEntries(CORNERS.flatMap(key => (box[key] ? [[key, Math.max(0, Number(box[key]) - less)]] : [])))

/** The box in screen px: what `scaleBox` gives, with what the parent decides. */
function boxStyle(style: FrameStyle, k: number, { row, flex }: Pick<Place, 'row' | 'flex'>): StyleDesc {
  const box = scaleBox(style.box, k) as StyleDesc & Record<string, number | string>
  const { push, move } = style
  if (style.place) {
    // The layer around it (`Placed`) puts it where it goes.
    for (const side of ['left', 'top', 'right', 'bottom']) delete box[side]
    if (typeof box.height === 'string') box.height = '100%'
    box.position = 'relative'
    box.flexShrink = 0
  } else if (box.position !== 'absolute') {
    if (!row && !box.alignSelf && (push?.left || push?.right)) box.alignSelf = push.left && push.right ? 'center' : push.left ? 'flex-end' : 'flex-start'
    // A page's blocks keep their height; a flex box's children shrink, but never a disc into a pill.
    if (box.flexShrink === undefined && (!flex || (typeof box.width === 'number' && typeof box.height === 'number'))) { if (!row || flex) box.flexShrink = 0 }
  }
  if (move && (move.x || move.y)) {
    if (box.position === 'absolute') { box.marginLeft = Number(box.marginLeft ?? 0) + move.x * k; box.marginTop = Number(box.marginTop ?? 0) + move.y * k }
    else { box.position = 'relative'; box.left = Number(box.left ?? 0) + move.x * k; box.top = Number(box.top ?? 0) + move.y * k }
  }
  return box
}

/** The one gradient of a box that its own background can hold. Under a border it would show at the border's soft outer edge. */
const direct = (style: FrameStyle) => { const [layer] = style.layers; return style.layers.length === 1 && !style.fill && layer!.kind === 'linear' && layer!.stops.length === 2 && layer!.angle % 90 === 0 && !style.box.borderTopWidth && apart(layer!.stops[0]!, layer!.stops[1]!) <= STEP ? layer as Extract<FrameLayer, { kind: 'linear' }> : null }
/** How far apart two colours are, in their widest channel. */
const apart = (a: FrameStop, b: FrameStop) => (a.color[3] < 1 || b.color[3] < 1 ? 0 : Math.max(...[0, 1, 2].map(i => Math.abs(a.color[i]! - b.color[i]!))))
const mix = (a: FrameStop, b: FrameStop, t: number): FrameStop => ({ at: a.at + (b.at - a.at) * t, color: [0, 1, 2, 3].map(i => a.color[i]! + (b.color[i]! - a.color[i]!) * t) as unknown as FrameStop['color'] })
const STEP = 72
/** GPUI blends two far colours darker in the middle than CSS does (white to black is 54 half way, not 127): a few of CSS's own colours
 *  between them keep it honest. */
const refined = (stops: FrameStop[]) => stops.flatMap((stop, i) => { const next = stops[i + 1], n = next ? Math.min(4, Math.ceil(apart(stop, next) / STEP)) : 0; return [stop, ...Array.from({ length: Math.max(0, n - 1) }, (_, j) => mix(stop, next!, (j + 1) / n))] })
/** GPUI squeezes a slanted gradient into the box's proportions; CSS keeps its angle. The angle and stops that come out as CSS's. */
function slanted(layer: Extract<FrameLayer, { kind: 'linear' }>, { width: w, height: h }: FrameSize): { layer: Extract<FrameLayer, { kind: 'linear' }>; /** The box to paint it on, so many times the size: CSS's line runs past the sides, to the corners. */ grow: number } {
  if (layer.angle % 90 === 0 || !w || !h) return { layer, grow: 1 }
  // On an exact diagonal its shader may measure along either side: a hair off, it takes the longer one.
  const a = ((layer.angle - 90) * Math.PI) / 180, x = Math.cos(a) * (w >= h ? 1.001 : 1), y = Math.sin(a) * (w >= h ? 1 : 1.001)
  const [dx, dy] = w > h ? [x, (y * w) / h] : [(x * h) / w, y]
  const line = Math.abs(w * x) + Math.abs(h * y), side = Math.abs(x) > Math.abs(y) ? w : h
  const grow = Math.max(1, line / side)
  return { grow, layer: { ...layer, angle: (Math.atan2(dy, dx) * 180) / Math.PI + 90, stops: layer.stops.map(s => ({ ...s, at: 0.5 + ((s.at - 0.5) * line) / (side * grow) })) } }
}
const linear = (layer: Extract<FrameLayer, { kind: 'linear' }>, from: number): StyleDesc['background'] => ({ type: 'linear-gradient', angle: layer.angle, stops: [{ color: colorText(layer.stops[from]!.color), position: layer.stops[from]!.at }, { color: colorText(layer.stops[from + 1]!.color), position: Math.min(1, Math.max(layer.stops[from]!.at + 0.0005, layer.stops[from + 1]!.at)) }] })

/** A ring is an outline, which follows the box's corners; GPUI's shadow keeps the box's own radius however far it spreads. */
const ringStyle = (ring: FrameStyle['rings'][number], k: number): StyleDesc => ({ outlineWidth: Math.max(Math.min(1, ring.to - ring.from), (ring.to - ring.from) * k), outlineColor: ring.color, outlineOffset: ring.from * k })
/** The rings inside the outermost one (or inside an `outline`): each on a box of its own. */
function Rings({ style, box }: { style: FrameStyle; box: StyleDesc }) {
  const { k } = useContext(Canvas)
  const rest = style.outline ? style.rings : style.rings.slice(0, -1)
  return rest.length ? <>{rest.map((ring, i) => <div key={i} style={{ ...COVER, ...corners(box as Record<string, number>), pointerEvents: 'none', ...ringStyle(ring, k) }} />)}</> : null
}

/** GPUI lays a shadow under the whole box where CSS cuts the box out of it, so under glass it would read as dirt: it is kept faint. */
const faint = (color: string) => color.replace(/[\d.]+\)$/, a => `${parseFloat(a) * 0.45})`)
function paint(style: FrameStyle, k: number): StyleDesc {
  const solid = groundOf(style) !== null && (style.layers.length > 0 || /, 1\)$/.test(style.fill ?? ''))
  const only = direct(style)
  return {
    ...(only ? { background: linear(only, 0) } : style.fill ? { backgroundColor: style.fill } : {}),
    ...(style.shadows.length ? { boxShadow: style.shadows.map(s => ({ offsetX: s.x * k, offsetY: s.y * k, blurRadius: s.blur * k, spreadRadius: s.spread * k, color: solid || s.inset ? s.color : faint(s.color), ...(s.inset ? { inset: true } : {}) })) } : {}),
    ...(style.outline ? { outlineWidth: Math.max(1, style.outline.width * k), outlineColor: style.outline.color, outlineOffset: style.outline.offset * k }
      : style.rings.length ? ringStyle(style.rings[style.rings.length - 1]!, k) : {}),
  }
}

/** The states a style may name: colours and opacity, which cost no layout. */
function stateStyle(raw: unknown): StyleDesc | null {
  if (!raw) return null
  const s = frameStyle(raw), out: StyleDesc = {}
  if (s.fill) out.backgroundColor = s.fill
  if (typeof s.box.opacity === 'number') out.opacity = s.box.opacity
  if (typeof s.box.borderColor === 'string') out.borderColor = s.box.borderColor
  return Object.keys(out).length ? out : null
}

function usePress(node: UiElement) {
  const { dispatch, interactive } = useUi()
  const { took } = useContext(Canvas)
  const name = handler(node.props, 'onClick')
  const hover = stateStyle(node.props.hover), active = stateStyle(node.props.press)
  if (!name) return { events: {}, states: hover ? { hover } : {} }
  const run = () => { took(); if (interactive) dispatch(name, node.props.send === undefined ? [] : [node.props.send as boolean]) }
  return {
    events: {
      role: node.props.role === 'switch' ? 'switch' : 'button', tabIndex: interactive ? 0 : -1, 'aria-label': str(node.props, 'label') ?? wordsIn(node.children).slice(0, 80), onClick: run,
      onKeyDown: (e: { key?: string; preventDefault?: () => void; stopPropagation?: () => void }) => { if (e.key === 'enter' || e.key === 'space') { e.preventDefault?.(); e.stopPropagation?.(); run() } },
    },
    states: { cursor: 'pointer' as const, ...(hover ? { hover } : {}), active: active ?? { opacity: 0.75 } },
  }
}
const wordsIn = (nodes: readonly UiNode[]): string => nodes.map(n => (n.kind === 'text' ? n.text : n.kind === 'element' ? wordsIn(n.children) : '')).join(' ').replace(/\s+/g, ' ').trim()

type PartProps = { node: UiElement; style: FrameStyle } & Place

function Box({ node, style, ink: above, room, row, flex, fit, fills, given }: PartProps) {
  const { k, opened } = useContext(Canvas)
  const { events, states } = usePress(node)
  const ink = frameInk(above, style)
  const size = frameSize(style, room, !!row, !fit, given)
  if (fills && size.height === undefined && room.height !== undefined) size.height = room.height
  const inner = innerSize(style, size)
  const box = boxStyle(style, k, { row, flex })
  if (fills) box.flexGrow ??= 1
  if (box.aspectRatio && size.width !== undefined && size.height !== undefined) { delete box.aspectRatio; box.height = size.height * k; box.flexShrink = 0 }
  // Only the viewer scrolls down a list inside a canvas; sideways it scrolls everywhere.
  if (!opened) { if (box.overflow === 'scroll') box.overflow = 'hidden'; if (box.overflowY === 'scroll') { delete box.overflowY; box.overflow = 'hidden' } }
  return <div testId={`ui-${node.id}${opened ? '-full' : ''}`} {...events} {...(style.backdrop ? { backdrop: { blur: style.backdrop.blur * k, saturation: style.backdrop.saturation, radius: Math.min(999, Number(box.borderTopLeftRadius ?? 0)) } } : {})} {...turned(style)}
    style={{ display: 'flex', flexDirection: style.row ? 'row' : 'column', ...box, ...paint(style, k), ...states }}>
    <Layers style={style} box={{ ...box }} size={inner} pad={style.box} />
    <Rings style={style} box={box} />
    <FrameChildren nodes={node.children} style={style} ink={ink} inner={inner} />
  </div>
}

/** `scale` and `rotate`, painted after layout. A box keeps its edges level (GPUI turns only glyphs and icons), so only its scale counts. */
function turned(style: FrameStyle, rotates = false) {
  const m = style.move
  return m && (m.scale !== 1 || (rotates && m.rotate)) ? { paintTransform: { initial: false as const, animate: { scale: m.scale, ...(rotates ? { rotate: m.rotate } : {}) } } } : {}
}

/** Gradients under a box's children. GPUI blends two colours along a line; more are laid one over the other, each fading in where
 *  its stretch begins, and a radial one is a mask per colour. */
export function Layers({ style, box, size, pad }: { style: FrameStyle; box: Record<string, unknown>; size: FrameSize; pad: FrameStyle['box'] }) {
  const { k } = useContext(Canvas)
  if (!style.layers.length || direct(style)) return null
  const round = corners(box as Record<string, number | string>, Number(box.borderTopWidth ?? 0))
  const n = (key: string) => Number(pad[key] ?? 0)
  const full: FrameSize = { ...(size.width !== undefined ? { width: size.width + n('paddingLeft') + n('paddingRight') } : {}), ...(size.height !== undefined ? { height: size.height + n('paddingTop') + n('paddingBottom') } : {}) }
  return <>{style.layers.map((layer, i) => layer.kind === 'radial' ? <Radial key={i} layer={layer} size={full} round={round} k={k} /> : <Linear key={i} layer={layer} size={full} round={round} k={k} />)}</>
}
const COVER = { position: 'absolute', left: 0, top: 0, right: 0, bottom: 0 } as const

function Linear({ layer: written, size, round, k }: { layer: Extract<FrameLayer, { kind: 'linear' }>; size: FrameSize; round: StyleDesc; k: number }) {
  const { layer, grow } = useMemo(() => slanted({ ...written, stops: refined(written.stops) }, size), [written, size.width, size.height])
  const out = grow > 1 ? { x: (-(grow - 1) / 2) * size.width! * k, y: (-(grow - 1) / 2) * size.height! * k } : null
  const at: StyleDesc = out ? { position: 'absolute', left: out.x, right: out.x, top: out.y, bottom: out.y } : { ...COVER, ...round }
  const { stops } = layer
  const coats = stops.slice(1).map((stop, i) => {
    const before = stops[i]!, from = i === 0 ? before : { at: before.at, color: [stop.color[0], stop.color[1], stop.color[2], 0] as const }
    return <div key={i} style={{ ...at, background: linear({ ...layer, stops: [from, stop] }, 0) }} />
  })
  return out ? <div style={{ ...COVER, ...round, overflow: 'hidden' }}>{coats}</div> : <>{coats}</>
}

function Radial({ layer, size, round, k }: { layer: Extract<FrameLayer, { kind: 'radial' }>; size: FrameSize; round: StyleDesc; k: number }) {
  // The box's size is known for most; the rest tell it after their first layout.
  const [seen, setSeen] = useState<FrameSize | null>(null)
  const w = size.width ?? (seen?.width ?? 0) / k, h = size.height ?? (seen?.height ?? 0) / k
  const known = w > 0 && h > 0
  const docs = useMemo(() => {
    if (!known) return []
    const at = (v: string | number, of: number) => (typeof v === 'string' ? (parseFloat(v) / 100) * of : v)
    const x = at(layer.x, w), y = at(layer.y, h)
    // CSS's own radii reach the farthest corner; an ellipse keeps the sides' proportions.
    const dx = Math.max(x, w - x), dy = Math.max(y, h - y)
    const rx = Math.max(0.5, layer.rx !== undefined ? at(layer.rx, w) : layer.circle ? Math.hypot(dx, dy) : dx * Math.SQRT2), ry = Math.max(0.5, layer.ry !== undefined ? at(layer.ry, layer.circle ? w : h) : layer.circle ? rx : dy * Math.SQRT2)
    const mask = (stops: string) => svgDoc(w * k, h * k, `<defs><radialGradient id="g" gradientUnits="userSpaceOnUse" cx="0" cy="0" r="1" gradientTransform="translate(${x} ${y}) scale(${rx} ${ry})">${stops}</radialGradient></defs><rect width="${w}" height="${h}" fill="url(#g)"/>`, `0 0 ${w} ${h}`)
    const stop = (offset: number, alpha: number) => `<stop offset="${offset}" stop-color="#000" stop-opacity="${alpha}"/>`
    const { stops } = layer
    const rgb = (i: number) => stops[i]!.color.slice(0, 3).join()
    // One colour that only fades is one mask. Otherwise the outermost colour lies underneath and each one further in fades over it.
    if (stops.every((_, i) => rgb(i) === rgb(0))) return [{ color: colorText([stops[0]!.color[0], stops[0]!.color[1], stops[0]!.color[2], 1]), source: mask(stops.map(s => stop(s.at, s.color[3])).join('')) }]
    return stops.map((s, i) => ({ color: colorText(s.color), source: i === stops.length - 1 ? mask(stop(0, 1) + stop(1, 1)) : mask(stop(s.at, 1) + stop(stops[i + 1]!.at, 0)) })).reverse().filter((_, i, all) => stops[all.length - 1 - i]!.color[3] > 0)
  }, [layer, w, h, k, known])
  return <div style={{ ...COVER, ...round, overflow: 'hidden' }} {...(size.width === undefined || size.height === undefined ? { onLayout: (e: { width?: number; height?: number }) => setSeen({ width: e.width, height: e.height }) } : {})}>
    {docs.map((doc, i) => <svg key={i} source={doc.source} style={{ ...COVER, width: w * k, height: h * k, color: doc.color }} />)}
  </div>
}

// ---- Words ---------------------------------------------------------------------------------------------------------------

const textStyle = (ink: FrameInk, k: number): StyleDesc => ({
  color: ink.color, fontSize: ink.size * k, lineHeight: inkLine(ink) * k, fontWeight: ink.weight, fontFamily: FAMILY[ink.family], textAlign: ink.align, userSelect: 'none',
  ...(ink.nowrap ? { whiteSpace: 'nowrap' as const } : {}), ...(ink.underline ? { textDecoration: 'underline' as const } : ink.line_through ? { textDecoration: 'line-through' as const } : {}),
})

type Piece = { key: string; ink: FrameInk; text: string; node?: undefined } | { key: string; node: UiElement; ink: FrameInk; text?: undefined }
function piecesOf(nodes: readonly UiNode[], ink: FrameInk): Piece[] {
  const out: Piece[] = []
  for (const node of nodes) {
    if (node.kind === 'text') out.push({ key: node.id, ink, text: inkText(ink, node.text.replace(/[ \t\r]*\n[ \t\r]*/g, '\n').replace(/[ \t]+/g, ' ')) })
    else if (node.kind === 'element' && node.type === 'FrameText' && !Object.keys(frameStyle(node.props.style).box).some(key => key !== 'opacity') && !node.props.onClick) out.push(...piecesOf(node.children, frameInk(ink, frameStyle(node.props.style))))
    else if (node.kind === 'element') out.push({ key: node.id, node, ink })
  }
  return out
}

function Run({ nodes, ink, room, style }: { nodes: readonly UiNode[]; style?: FrameStyle } & Place) {
  const { k } = useContext(Canvas)
  const pieces = useMemo(() => piecesOf(nodes, ink), [nodes, ink])
  // In a box as wide as its words, words that fit keep one line: asked for their least width they would answer one letter.
  const wide = pieces.reduce((sum, p) => sum + (p.text === undefined ? inkLine(p.ink) : textWidth(p.text, p.ink.size, p.ink.weight) + p.text.length * Math.max(0, p.ink.spacing)), 0) * 1.04
  const single = room.loose !== undefined && !style?.clamp && wide <= room.loose
  if (pieces.every(p => p.text !== undefined && p.ink === pieces[0]!.ink)) {
    const text = pieces.map(p => p.text).join('').trim()
    if (!text) return null
    const one = pieces[0]!.ink
    const letters = one.spacing >= 0.4 && text.length <= 40 && !text.includes('\n') && wide <= (room.width ?? room.loose ?? room.under ?? 0)
    if (one.italic) return <Italic text={text} ink={one} k={k} width={Math.min(wide + 2, room.width ?? room.loose ?? room.under ?? wide)} />
    if (letters) return <Spaced text={text} ink={one} k={k} />
    return <text style={{ ...textStyle(one, k), minWidth: 0, ...(style?.clamp ? { lineClamp: style.clamp, overflow: 'hidden', textOverflow: 'ellipsis' } : style?.ellipsis ? { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } : single && !text.includes('\n') ? { whiteSpace: 'nowrap', flexShrink: 0 } : {}) }}>{text}</text>
  }
  return <Mixed pieces={pieces} ink={ink} room={room} k={k} whole={single} />
}

/** Letters set apart: a short label in capitals. Native text has no letter spacing, so each letter is laid out by itself; tighter
 *  headings keep the font's own spacing, whose pairs would be lost this way. */
function Spaced({ text, ink, k }: { text: string; ink: FrameInk; k: number }) {
  const style: StyleDesc = { ...textStyle(ink, k), whiteSpace: 'nowrap', flexShrink: 0 }
  return <div role="text" aria-label={text} style={{ display: 'flex', flexDirection: 'row', flexShrink: 0, columnGap: ink.spacing * k, justifyContent: ink.align === 'center' ? 'center' : ink.align === 'right' ? 'flex-end' : 'flex-start' }}>
    {[...text].map((letter, i) => letter === ' ' ? <div key={i} style={{ width: ink.size * 0.28 * k, flexShrink: 0 }} /> : <text key={i} style={style}>{letter}</text>)}
  </div>
}

/** A native `<text>` cannot slant; Markdown's emphasis can. */
function Italic({ text, ink, k, width }: { text: string; ink: FrameInk; k: number; width: number }) {
  const t = useTheme()
  const theme = useMemo(() => {
    const base = cachedMarkdownTheme(t)
    return { ...base, text: ink.color, fontSans: FAMILY[ink.family], metrics: { ...base.metrics, mdTextSize: ink.size * k, mdLineHeight: inkLine(ink) * k } }
  }, [t, ink, k])
  const source = ink.weight >= 600 ? `***${escape(text)}***` : `*${escape(text)}*`
  return <div style={{ display: 'flex', flexDirection: 'row', justifyContent: ink.align === 'center' ? 'center' : ink.align === 'right' ? 'flex-end' : 'flex-start' }}><markdown source={source} theme={theme} style={{ width: width * k, color: ink.color, textAlign: ink.align }} /></div>
}
const escape = (text: string) => text.replace(/[\\`*_{}[\]<>()#+\-.!|~]/g, c => `\\${c}`)

/** Inter's box around its baseline, in ems (SF's is within a hair). */
const ASCENT = 0.969, DESCENT = 0.242
const baseline = (ink: FrameInk) => (inkLine(ink) - (ASCENT + DESCENT) * ink.size) / 2 + ASCENT * ink.size

/** Words in more than one style. Native text has one, so each word is laid out by itself: the line still breaks between words, and
 *  all of them stand on one baseline. */
function Mixed({ pieces, ink, room, k, whole }: { pieces: readonly Piece[]; ink: FrameInk; room: FrameSize; k: number; whole: boolean }) {
  const low = Math.max(...pieces.map(p => (p.text === undefined ? 0 : baseline(p.ink))))
  const parts: ReactNode[] = []
  pieces.forEach((piece, i) => {
    if (piece.text === undefined) { parts.push(<div key={piece.key} style={{ display: 'flex', alignItems: 'center', flexShrink: 0, minHeight: inkLine(ink) * k }}><FrameNode node={piece.node} ink={piece.ink} room={room} row /></div>); return }
    const style = textStyle(piece.ink, k), drop = (low - baseline(piece.ink)) * k, space = piece.ink.size * 0.28 * k
    piece.text.split('\n').forEach((line, l) => {
      if (l) parts.push(<div key={`${piece.key}:${i}:br${l}`} style={{ width: '100%', height: 0 }} />)
      for (const [w, match] of [...line.matchAll(/(\s*)(\S+)(\s*)/g)].entries()) {
        const [, before, word, after] = match
        parts.push(<text key={`${piece.key}:${i}:${l}:${w}`} style={{ ...style, whiteSpace: 'nowrap', flexShrink: 0, ...(drop > 0.2 ? { marginTop: drop } : {}), ...(before && w === 0 && i > 0 ? { marginLeft: space } : {}), ...(after ? { marginRight: space } : {}) }}>{word}</text>)
      }
    })
  })
  return <div style={{ display: 'flex', flexDirection: 'row', flexWrap: ink.nowrap || whole ? 'nowrap' : 'wrap', minWidth: 0, justifyContent: ink.align === 'center' ? 'center' : ink.align === 'right' ? 'flex-end' : 'flex-start' }}>{parts}</div>
}

/**
 * Words beside other things in a row. The text engine can break anywhere, so a row that asks how narrow they may get is told one
 * letter; CSS never goes under a word. Short words therefore keep one line, and long ones start from their whole width and give way.
 */
function besideStyle(nodes: readonly UiNode[], ink: FrameInk, style: FrameStyle, room: FrameSize, k: number): StyleDesc {
  if (style.box.flexBasis !== undefined || style.box.width !== undefined) return { minWidth: 0 }
  const wide = textWidth(inkText(ink, wordsIn(nodes)), ink.size, ink.weight)
  return wide <= (room.width ?? room.loose ?? 390) * 0.8 ? { flexShrink: 0 } : { flexShrink: 1, flexBasis: (wide * 1.02 + 2) * k, minWidth: 0 }
}

function Words({ node, style, ink: above, room, row, flex, fit, given }: PartProps) {
  const { k, opened } = useContext(Canvas)
  const { events, states } = usePress(node)
  const ink = frameInk(above, style)
  const inner = innerSize(style, frameSize(style, room, !!row, !fit, given))
  const box = boxStyle(style, k, { row, flex })
  Object.assign(box, row && !style.ellipsis && !style.clamp ? besideStyle(node.children, ink, style, room, k) : row ? { minWidth: 0 } : {})
  return <div testId={`ui-${node.id}${opened ? '-full' : ''}`} {...events} {...(style.backdrop ? { backdrop: { blur: style.backdrop.blur * k, saturation: style.backdrop.saturation, radius: Math.min(999, Number(box.borderTopLeftRadius ?? 0)) } } : {})} {...turned(style, true)}
    style={{ display: 'flex', flexDirection: style.row ? 'row' : 'column', ...box, ...paint(style, k), ...states }}>
    <Layers style={style} box={{ ...box }} size={inner} pad={style.box} />
    <Run nodes={node.children} ink={ink} room={inner} style={style} />
  </div>
}

// ---- Icons, pictures, images ---------------------------------------------------------------------------------------------

function Mark({ node, style, ink, row, flex }: PartProps) {
  const { k } = useContext(Canvas)
  const { events, states } = usePress(node)
  const source = iconSource(str(node.props, 'name'))
  if (!source) return null
  const box = boxStyle(style, k, { row, flex })
  return <div {...events} {...turned(style, true)} style={{ display: 'flex', ...box, ...states }}><svg source={source} style={{ width: box.width, height: box.height, flexShrink: 0, color: style.ink?.color ?? ink.color }} /></div>
}

function Picture({ node, style, ink, room, row, flex }: PartProps) {
  const { k } = useContext(Canvas)
  const { events, states } = usePress(node)
  const box = boxStyle(style, k, { row, flex })
  const { width = 24, height = 24 } = frameSize(style, room, !!row)
  const layers = node.props.layers as unknown as readonly FrameInkLayer[], view = str(node.props, 'view', '0 0 24 24')
  const sources = useMemo(() => (Array.isArray(layers) ? layers.map(l => svgDoc(width * k, height * k, l.body, view)) : []), [layers, view, width, height, k])
  const plain = style.ink?.color ?? ink.color
  return <div {...events} {...turned(style, true)} style={{ display: 'flex', ...box, width: width * k, height: height * k, ...states }}>
    {sources.map((source, i) => <svg key={i} source={source} style={{ ...COVER, width: width * k, height: height * k, color: layers[i]!.color ?? plain }} />)}
  </div>
}

function Photo({ node, style, room, row, flex, given }: PartProps) {
  const { k, opened } = useContext(Canvas)
  const { events, states } = usePress(node)
  const { width = 160, height } = frameSize(style, room, !!row, true, given)
  const box = boxStyle(style, k, { row, flex })
  delete box.aspectRatio
  const src = str(node.props, 'src'), alt = str(node.props, 'label', '')
  const tall = height ?? width * 0.75
  return <div testId={`ui-${node.id}${opened ? '-full' : ''}`} {...events} style={{ display: 'flex', ...box, width: typeof box.width === 'string' ? box.width : width * k, height: tall * k, overflow: 'hidden', backgroundColor: style.fill ?? 'rgba(127, 127, 127, 0.18)', ...paint(style, k), ...states }}>
    {src && <Shown node={node} alt={alt} width={width * k} height={tall * k} fit={style.fit ?? 'cover'} />}
  </div>
}

/** The picture, cropped to its box; nothing but the box's ground while it loads or when it cannot. One from an address the block made
 *  up at run time waits for a press, as everywhere (`pictures.ts`). */
function Shown({ node, alt, width, height, fit }: { node: UiElement; alt: string; width: number; height: number; fit: 'cover' | 'contain' }) {
  const { interactive } = useUi()
  const { took } = useContext(Canvas)
  const pictures = useMemo(() => [uiPicture(node)], [node])
  const { states, retry } = usePictures(pictures)
  const state = states[0]!
  const files = useImageFiles(state.kind === 'ready' ? state.file : '', Math.ceil(width / 100) * 200, null)
  const [failed, setFailed] = useState('')
  if (state.kind === 'ask') return <div role="button" aria-label={`Load the picture from ${state.host}`} tabIndex={interactive ? 0 : -1} onClick={() => { took(); retry(0) }} onKeyDown={(e: { key?: string }) => { if (e.key === 'enter' || e.key === 'space') retry(0) }}
    style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: '100%', height, cursor: 'pointer' }}><text style={{ color: '#ffffff', fontSize: 11, lineHeight: 14, fontWeight: 500, fontFamily: UI_FONT, backgroundColor: 'rgba(0, 0, 0, 0.6)', borderRadius: 6, paddingLeft: 6, paddingRight: 6 }}>{`Load from ${state.host}`}</text></div>
  return files && failed !== files.inline ? <img src={files.inline} alt={alt} objectFit={fit} onLoad={e => { if ((e as { value?: unknown }).value === 'failed') setFailed(files.inline) }} style={{ width: '100%', height, pointerEvents: 'none' }} /> : null
}

export { FRAME_INK }
