// `Frame`: a mockup of an app or a page on a canvas of its own (rules: `frame.ts` in the shared client; its parts: `frameParts.tsx`).
// The canvas has a fixed size and is drawn whole at the scale that fits the reply, and a click opens it as large as the window
// allows, still live. Kybern draws only what is around it: a device's edge, the caption, the ring of a chosen one. Nothing on the
// canvas leaves it.
import { useContext, useMemo, useRef, useState } from 'react'
import type { PublicInstance } from '@gpuix/react'
import type { UiElement } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { lightness, readColor } from '../../../../../packages/kybern-client/src/ui/frameColor.ts'
import { FRAME, frameCanvas, frameInk, frameScale, frameStyle, groundOf, innerSize, type FrameSize } from '../../../../../packages/kybern-client/src/ui/frame.ts'
import { useControls } from '../../kit/controls.ts'
import { useNativeWindowSize } from '../../native/layout-hooks.ts'
import { Dialog, DialogHeader } from '../../nav/overlay.tsx'
import { useTranscriptRowLease } from '../../transcript/Window.tsx'
import { ink as alphaInk, useTheme } from '../../ui.tsx'
import { CAPTION, UI_FONT } from './context.tsx'
import { Canvas, FRAME_INK, FrameChildren, Layers, type CanvasContext } from './frameParts.tsx'
import { svgDoc } from './geometry.ts'
import { bool, str } from './props.ts'
import { useAvailable } from './width.tsx'

/** The tallest a canvas stands in a reply. Its words still read at this size, and a tap shows the rest. */
const TALL = 640
/** A phone's edge and a window's bar, in canvas px. */
const BEZEL = 9, BAR = 38
const PRESS_MS = 80

export function Frame({ node }: { node: UiElement }) {
  const t = useTheme()
  const c = useControls()
  const room = useAvailable()
  const [open, setOpen] = useState(false)
  const box = useRef<PublicInstance | null>(null)
  const canvas = useMemo(() => frameCanvas(node.props), [node.props])
  const caption = str(node.props, 'caption'), note = str(node.props, 'note'), selected = bool(node.props, 'selected')
  // The edge, and the ring of a chosen one, are part of what has to fit; the ring's room is there for all, so choosing moves nothing.
  const edge = canvas.device === 'phone' ? BEZEL * 2 : 0, ring = 5
  const k = frameScale({ width: canvas.width + edge, ...(canvas.height ? { height: canvas.height + edge } : {}) }, Math.max(80, (room || 680) - ring * 2), TALL)
  const took = useRef(0)
  const show = () => { if (Date.now() - took.current > PRESS_MS) setOpen(true) }
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, minWidth: 0, paddingTop: ring, paddingBottom: ring }}>
    <div ref={box} testId={`ui-${node.id}-open`} role="button" tabIndex={0} aria-label={`Open ${caption ?? 'the mockup'} at full size`} onClick={show} onKeyDown={(e: { key?: string }) => { if (e.key === 'enter') setOpen(true) }}
      style={{ display: 'flex', flexDirection: 'column', flexShrink: 0, borderRadius: outerRadius(canvas, k), ...(selected ? { outlineWidth: 2, outlineColor: c.accent, outlineOffset: 3 } : { focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 3 } }) }}>
      <Device node={node} canvas={canvas} k={k} opened={false} took={() => { took.current = Date.now() }} />
    </div>
    {(caption || note) && <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2, minWidth: 0, maxWidth: Math.min(room || 680, Math.max(220, canvas.width * k)) }}>
      {caption && <text style={{ color: t.text, fontSize: 13, lineHeight: 18, fontWeight: 600, fontFamily: UI_FONT, textAlign: 'center', userSelect: 'text' }}>{caption}</text>}
      {note && <text style={{ color: t.textSecondary, fontSize: CAPTION.size, lineHeight: CAPTION.lineHeight, fontFamily: UI_FONT, textAlign: 'center', userSelect: 'text' }}>{note}</text>}
    </div>}
    {open && <Viewer node={node} canvas={canvas} title={caption ?? 'Mockup'} onClose={() => setOpen(false)} />}
  </div>
}

type CanvasSize = ReturnType<typeof frameCanvas>
const outerRadius = (canvas: CanvasSize, k: number) => (canvas.radius + (canvas.device === 'phone' ? BEZEL : 0)) * (canvas.device === 'phone' ? k : 1)

/** The canvas as large as the window holds it, and as live as in the reply: it is the same node of the same session. */
function Viewer({ node, canvas, title, onClose }: { node: UiElement; canvas: CanvasSize; title: string; onClose: () => void }) {
  const size = useNativeWindowSize()
  useTranscriptRowLease(true)
  const edge = canvas.device === 'phone' ? BEZEL * 2 : 0
  const wide = size.width - 32 - 48, tall = size.height - 32 - 48 - 28
  const k = frameScale({ width: canvas.width + edge, height: (canvas.height ?? 1) + edge + (canvas.device === 'window' ? BAR : 0) }, wide, tall)
  return <Dialog testId="ui-frame-viewer" width={Math.max(360, (canvas.width + edge) * k + 48)} radius={16} onClose={onClose}>
    <DialogHeader title={title} onClose={onClose} />
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', flexGrow: 1, minHeight: 0, overflowY: 'scroll', paddingTop: 4, paddingBottom: 24, paddingLeft: 24, paddingRight: 24 }}>
      <Device node={node} canvas={canvas} k={k} opened={true} took={() => {}} />
    </div>
  </Dialog>
}

function Device({ node, canvas, k, opened, took }: { node: UiElement; canvas: CanvasSize; k: number; opened: boolean; took: () => void }) {
  const t = useTheme()
  const latest = useRef(took)
  latest.current = took
  const context = useMemo<CanvasContext>(() => ({ k, opened, took: () => latest.current() }), [k, opened])
  const line = alphaInk(t, t.contrast ? 0.5 : t.variant === 'dark' ? 0.2 : 0.14)
  const surface = <Canvas.Provider value={context}><Surface node={node} canvas={canvas} /></Canvas.Provider>
  if (canvas.device === 'phone') return <div style={{ display: 'flex', padding: BEZEL * k, borderRadius: outerRadius(canvas, k), backgroundColor: '#050506', outlineWidth: 1, outlineColor: line, outlineOffset: 0 }}>{surface}</div>
  if (canvas.device === 'none') return <div style={{ display: 'flex', borderRadius: canvas.radius, outlineWidth: 1, outlineColor: line, outlineOffset: 0 }}>{surface}</div>
  const light = isLight(node)
  return <div style={{ display: 'flex', flexDirection: 'column', borderRadius: canvas.radius, outlineWidth: 1, outlineColor: line, outlineOffset: 0 }}>
    <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8 * k, height: BAR * k, paddingLeft: 14 * k, borderTopLeftRadius: canvas.radius, borderTopRightRadius: canvas.radius, backgroundColor: light ? '#ececee' : '#29292c' }}>
      {[0, 1, 2].map(i => <div key={i} style={{ width: 12 * k, height: 12 * k, borderRadius: 6 * k, flexShrink: 0, backgroundColor: light ? '#c9c9cd' : '#4c4c51' }} />)}
    </div>
    {surface}
  </div>
}

/** What the canvas is filled with: its own style, else its only box's, so a page that ends early goes on to the bottom edge. */
function groundStyle(node: UiElement) {
  const own = frameStyle(node.props.style), only = node.children.length === 1 ? node.children[0]! : null
  const inner = only?.kind === 'element' && only.type === 'FrameBox' ? frameStyle(only.props.style) : null
  return { own, ground: groundOf(own) ?? (inner && groundOf(inner)) ?? '#ffffff', fills: !!inner && inner.box.height === undefined && inner.box.position !== 'absolute' }
}
const isLight = (node: UiElement) => lightness(readColor(groundStyle(node).ground) ?? [255, 255, 255, 1]) > 0.5

function Surface({ node, canvas }: { node: UiElement; canvas: CanvasSize }) {
  const { k } = useContext(Canvas)
  const { own, ground, fills } = useMemo(() => groundStyle(node), [node])
  const ink = frameInk(FRAME_INK, own), inked = ink.auto ? { ...ink } : ink
  if (ink.auto) inked.color = lightness(readColor(ground)!) > 0.5 ? FRAME_INK.color : '#f5f5f7'
  const stable = useRef(inked)
  if (stable.current.color !== inked.color || stable.current.size !== inked.size || stable.current.family !== inked.family || stable.current.weight !== inked.weight) stable.current = inked
  const size: FrameSize = useMemo(() => ({ width: canvas.width, ...(canvas.height ? { height: canvas.height } : {}) }), [canvas])
  const round = canvas.device === 'phone' ? canvas.radius * k : canvas.radius
  const corner = { borderTopLeftRadius: canvas.device === 'window' ? 0 : round, borderTopRightRadius: canvas.device === 'window' ? 0 : round, borderBottomLeftRadius: round, borderBottomRightRadius: round }
  const pad = own.box, p = (key: string) => Number(pad[key] ?? 0) * k
  return <div testId={`ui-${node.id}-canvas`} {...(process.env.FRAME_CACHE && canvas.height ? { cache: true } : {})} style={{ display: 'flex', flexDirection: 'column', position: 'relative', width: canvas.width * k, ...(canvas.height ? { height: canvas.height * k } : { maxHeight: FRAME.tallest * k }), overflow: 'hidden', flexShrink: 0, ...corner, backgroundColor: ground }}>
    <Layers style={{ ...own, fill: ground }} box={corner} size={size} pad={{}} />
    <div style={{ display: 'flex', flexDirection: own.row ? 'row' : 'column', flexGrow: 1, minHeight: 0, position: 'relative', paddingTop: p('paddingTop'), paddingBottom: p('paddingBottom'), paddingLeft: p('paddingLeft'), paddingRight: p('paddingRight'), rowGap: p('rowGap'), columnGap: p('columnGap'), ...(own.box.alignItems ? { alignItems: String(own.box.alignItems) } : {}), ...(own.box.justifyContent ? { justifyContent: String(own.box.justifyContent) } : {}) }}>
      <FrameChildren nodes={node.children} style={own} ink={stable.current} inner={innerSize(own, size)} fills={fills} />
    </div>
    {canvas.device === 'phone' && <Status light={isLight(node)} k={k} look={str(node.props, 'status', 'auto')} width={canvas.width} />}
  </div>
}

/** What every phone shows: the time and its signals above, the bar to swipe below. Drawn over the canvas, so no mockup has to. */
const SIGNALS = '<rect x="0" y="7" width="3" height="4" rx="1" fill="#000"/><rect x="4.7" y="5" width="3" height="6" rx="1" fill="#000"/><rect x="9.4" y="2.6" width="3" height="8.4" rx="1" fill="#000"/><rect x="14.1" y="0" width="3" height="11" rx="1" fill="#000"/><path d="M24 4.2a9.6 9.6 0 0 1 13 0M26.2 6.7a6.3 6.3 0 0 1 8.6 0M28.5 9.2a3 3 0 0 1 4 0" fill="none" stroke="#000" stroke-width="1.9" stroke-linecap="round"/><rect x="43.5" y=".5" width="22" height="10.4" rx="3.2" fill="none" stroke="#000" stroke-opacity=".45"/><rect x="45" y="2" width="19" height="7.4" rx="1.9" fill="#000"/><path d="M67 4v3.6a2 2 0 0 0 0-3.6z" fill="#000" fill-opacity=".5"/>'
function Status({ light, look, width, k }: { light: boolean; look: string; width: number; k: number }) {
  if (look === 'none') return null
  const color = look === 'light' ? '#ffffff' : look === 'dark' ? '#000000' : light ? '#000000' : '#ffffff'
  const u = (width / FRAME.phone.width) * k
  return <>
    <div style={{ position: 'absolute', left: 0, right: 0, top: 0, height: 54 * u, display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingLeft: 48 * u, paddingRight: 30 * u, paddingTop: 6 * u, pointerEvents: 'none' }}>
      <text style={{ color, fontSize: 17 * u, lineHeight: 22 * u, fontWeight: 600, fontFamily: UI_FONT }}>9:41</text>
      <svg source={svgDoc(69 * u, 12 * u, SIGNALS, '0 0 69 12')} style={{ width: 69 * u, height: 12 * u, color }} />
    </div>
    <div style={{ position: 'absolute', left: (width * k - 136 * u) / 2, bottom: 8 * u, width: 136 * u, height: 5 * u, borderRadius: 3 * u, backgroundColor: color, opacity: 0.85, pointerEvents: 'none' }} />
  </>
}
