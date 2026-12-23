// `Gallery` and `Image`: pictures side by side at one height, wrapped to the block's width, each with its caption; `compare` puts
// two at one scale beside each other, or one over the other behind a divider to drag. Where everything stands is arithmetic
// (`packages/kybern-client/src/ui/gallery.ts`); the files are read by `pictures.ts`; a press opens the app's own viewer, which
// goes through the whole gallery and closes back into the picture it shows.
import { memo, useMemo, useRef, useState, type ReactNode } from 'react'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import type { UiElement } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { UI_DRAW } from '../../../../../packages/kybern-client/src/ui/draw.ts'
import { shapeOf, uiCompareLabels, uiComparePair, uiComparePairs, uiFileName, uiGalleryParts, uiGuessShape, uiPicture, uiPictureName, uiPictureRows, uiPictureSize, type UiFrame, type UiPicture, type UiPictureSize } from '../../../../../packages/kybern-client/src/ui/gallery.ts'
import { videoReference } from '../../../../../packages/kybern-client/src/responseImages.ts'
import { Button } from '../../kit/Button.tsx'
import { useControls } from '../../kit/controls.ts'
import { Segmented } from '../../kit/Segmented.tsx'
import { ImageViewer, type MorphSource } from '../../motion/ImageMorph.tsx'
import { useLoopVisibility } from '../../native/loop-visibility.ts'
import { PATCHED_NATIVE } from '../../native/local-build.ts'
import { usePaneAccess } from '../../state.ts'
import { openTabFromPane } from '../../tabs/open.ts'
import { T } from '../../transcript/glyphs.ts'
import { useImageFiles } from '../../transcript/imageFiles.ts'
import { ThreadVideo } from '../../transcript/ThreadVideo.tsx'
import { useTranscriptFocusRestoration } from '../../transcript/Window.tsx'
import { ink, Label, REDUCED_MOTION, useTheme } from '../../ui.tsx'
import { CAPTION, HEADING, useKept, useUi } from './context.tsx'
import { LeftOut } from './leftOut.tsx'
import { UiNodeView } from './Node.tsx'
import { usePictures, useSizes, type PictureState } from './pictures.ts'
import { bool, num, oneOf } from './props.ts'
import { surfaceFill } from './surface.tsx'
import { textWidth, useAvailable } from './width.tsx'

/** Between pictures; rows, which have captions under them, stand a little further apart. */
const GAP = 12, ROWS = 16, SECTIONS = 24
const RADIUS = 10
type Device = 'none' | 'phone' | 'window'
const DEVICES = ['none', 'phone', 'window'] as const
/** What each frame adds: a phone's edge all round, a window's bar and its hairlines. */
const FRAME: Record<Device, UiFrame> = { none: { x: 0, y: 0 }, phone: { x: 10, y: 10 }, window: { x: 2, y: 23 } }

/** The outline on every picture: pure black or white, so it never tints the edge. */
const useOutline = () => (useTheme().variant === 'dark' ? 'rgba(255, 255, 255, 0.1)' : 'rgba(0, 0, 0, 0.1)')
const longestWord = (text: string) => Math.max(0, ...text.split(/\s+/).map(word => textWidth(word, CAPTION.size, 500)))

/** A picture and everything the block knows about it. */
interface Shown { picture: UiPicture; index: number; state: PictureState; shape: number; most: number | undefined; /** Its room has its final shape. */ laid: boolean }

export const Gallery = memo(function Gallery({ node }: { node: UiElement }) {
  const parts = useMemo(() => uiGalleryParts(node.children), [node.children])
  return <Pictures id={node.id} parts={parts} compare={bool(node.props, 'compare')} device={oneOf(node.props, 'device', DEVICES, 'none')} />
})

export const Image = memo(function Image({ node }: { node: UiElement }) {
  const { threadId } = useUi()
  const picture = useMemo(() => uiPicture(node), [node])
  // `height` without `width` is how tall to draw it.
  const height = num(node.props, 'height')
  const parts = useMemo(() => [{ kind: 'pictures' as const, id: node.id, pictures: [picture] }], [picture])
  if (threadId && videoReference(picture.src)) return <ThreadVideo threadId={threadId} source={picture.src} alt={uiPictureName(picture)} />
  return <Pictures id={node.id} parts={parts} compare={false} device="none" {...(height && !picture.size ? { tallest: Math.max(16, Math.min(640, height)) } : {})} />
})

function Pictures({ id, parts, compare, device, tallest }: { id: string; parts: ReturnType<typeof uiGalleryParts>; compare: boolean; device: Device; tallest?: number }) {
  const t = useTheme()
  const { threadId } = useUi()
  const pane = usePaneAccess()
  const renderer = useGpuixRequired()
  const restoreFocus = useTranscriptFocusRestoration()
  const everything = useMemo(() => parts.flatMap(part => (part.kind === 'pictures' ? part.pictures : [])), [parts])
  const [all, setAll] = useKept(`${id}:all`, () => false)
  // A few more than the first stretch are shown at once: a button for two pictures is not worth a press.
  const folded = !all && everything.length > UI_DRAW.picturesFirst + 4
  const limit = folded ? UI_DRAW.picturesFirst : UI_DRAW.pictures
  const pictures = useMemo(() => everything.slice(0, limit), [everything, limit])
  const { states, settled, retry } = usePictures(pictures)
  const { sizes, open: laid } = useSizes(pictures, states, settled)
  const shown = useMemo(() => {
    const shapes = sizes.filter(size => size !== undefined).map(shapeOf)
    return pictures.map((picture, index): Shown => {
      const size = sizes[index]
      return { picture, index, state: states[index]!, laid, shape: size ? shapeOf(size) : uiGuessShape(picture, device, shapes), most: Math.min(size?.height ?? Infinity, tallest ?? Infinity) }
    })
    // `states` is a new list every time; what it holds is not.
  }, [pictures, sizes, laid, device, tallest, ...states])

  const tiles = useRef(new Map<number, PublicInstance>())
  const [open, setOpen] = useState<{ index: number; from: MorphSource | null } | null>(null)
  const place = (index: number): MorphSource | null => {
    const tile = tiles.current.get(index)
    const rect = tile && renderer.getElementBounds?.(tile.id)
    return rect && rect.width > 0 && rect.height > 0 ? { rect, radius: RADIUS, fit: 'contain' } : null
  }
  // The viewer goes through the pictures that are here; one that is missing has nothing to show.
  const ready = shown.filter(s => s.state.kind === 'ready')
  const viewed = open && ready.find(s => s.index === open.index)
  const tile = (s: Shown): TileProps => ({
    shown: s, device, retry: () => retry(s.index), away: !!open?.from && open.index === s.index && PATCHED_NATIVE && !REDUCED_MOTION,
    hold: el => { if (el) tiles.current.set(s.index, el); else tiles.current.delete(s.index) },
    show: pointer => setOpen({ index: s.index, from: pointer ? place(s.index) : null }),
  })

  let at = 0
  return <div testId={`ui-${id}`} style={{ display: 'flex', flexDirection: 'column', gap: SECTIONS, minWidth: 0 }}>
    {parts.map(part => {
      if (part.kind === 'node') return folded && at >= pictures.length ? null : <UiNodeView key={part.id} node={part.node} />
      const from = at
      at += part.pictures.length
      const mine = shown.slice(from, at)
      if (!mine.length) return null
      return <div key={part.id} style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}>
        {part.title && <Label color={t.text} size={HEADING[3].size} lineHeight={HEADING[3].lineHeight} weight={HEADING[3].weight} style={{ whiteSpace: 'normal' }}>{part.title}</Label>}
        {compare && mine.length > 1 ? <Compare id={part.id} shown={mine} tile={tile} device={device} /> : <Rows shown={mine} tile={tile} device={device} />}
      </div>
    })}
    {folded && <div style={{ display: 'flex', flexDirection: 'row', marginLeft: -8 }}><Button variant="ghost" size="sm" testId={`ui-${id}-more`} onClick={() => setAll(true)}>{everything.length > UI_DRAW.pictures ? `Show ${UI_DRAW.pictures} of ${everything.length} pictures` : `Show all ${everything.length} pictures`}</Button></div>}
    {!folded && <LeftOut shown={pictures.length} total={everything.length} noun="pictures" />}
    {open && viewed?.state.kind === 'ready' && <ImageViewer testId="image-lightbox" src={viewed.state.file} label={uiPictureName(viewed.picture)} from={open.from} source={() => place(open.index)}
      {...(ready.length > 1 ? { among: { index: ready.indexOf(viewed), count: ready.length, caption: captionOf(viewed.picture), go: (next: number) => setOpen(o => o && { ...o, index: ready[next]!.index }) } } : {})}
      onClose={() => setOpen(null)}
      finalFocus={() => { const el = tiles.current.get(open.index); if (el) { if (restoreFocus) restoreFocus(el.id); else renderer.focusElement?.(el.id) } }}
      {...(threadId ? { onOpenInTab: () => openTabFromPane(pane.id, { kind: 'image', source: viewed.picture.src, label: uiPictureName(viewed.picture) }) } : {})} />}
  </div>
}
const captionOf = ({ label, caption, alt }: UiPicture) => [label, caption].filter(Boolean).join(' · ') || alt

function Rows({ shown, tile, device }: { shown: readonly Shown[]; tile: (s: Shown) => TileProps; device: Device }) {
  const width = useAvailable()
  const rows = useMemo(() => uiPictureRows(shown.map(s => s.shape), { width, gap: GAP, frame: FRAME[device], most: shown.map(s => s.most), words: shown.map(s => longestWord(`${s.picture.label} ${s.picture.caption}`)) }), [shown, width, device])
  return <div style={{ display: 'flex', flexDirection: 'column', gap: ROWS, minWidth: 0 }}>
    {rows.map(row => <div key={shown[row.from]!.picture.id} style={{ display: 'flex', flexDirection: 'row', alignItems: 'flex-start', gap: GAP, minWidth: 0 }}>
      {shown.slice(row.from, row.to).map(s => {
        const size = uiPictureSize(row, s.shape, width)
        return <div key={s.picture.id} style={{ display: 'flex', flexDirection: 'column', width: size.width + FRAME[device].x, flexShrink: 0, minWidth: 0 }}>
          <Tile {...tile(s)} size={size} />
          <Caption picture={s.picture} />
        </div>
      })}
    </div>)}
  </div>
}

function Caption({ picture: { label, caption } }: { picture: UiPicture }) {
  const t = useTheme()
  if (!label && !caption) return null
  return <div style={{ display: 'flex', flexDirection: 'column', marginTop: 6, minWidth: 0 }}>
    {label && <Label color={t.text} size={CAPTION.size} lineHeight={CAPTION.lineHeight} weight={500} style={{ whiteSpace: 'normal' }}>{label}</Label>}
    {caption && caption !== label && <Label color={t.textSecondary} size={CAPTION.size} lineHeight={CAPTION.lineHeight} style={{ whiteSpace: 'normal', userSelect: 'text' }}>{caption}</Label>}
  </div>
}

interface TileProps { shown: Shown; device: Device; hold: (el: PublicInstance | null) => void; show: (pointer: boolean) => void; retry: () => void; /** Its picture is in the viewer. */ away: boolean }

function Tile({ shown: { picture, state, laid }, device, hold, show, retry, away, size }: TileProps & { size: UiPictureSize }) {
  const t = useTheme()
  const c = useControls()
  const { interactive } = useUi()
  const name = uiPictureName(picture)
  const ready = state.kind === 'ready'
  const again = state.kind === 'ask' || (state.kind === 'failed' && state.retry)
  const press = !interactive ? undefined : ready ? show : again ? () => retry() : undefined
  const radius = device === 'phone' ? phoneRadius(size.width) - 5 : device === 'window' ? 0 : Math.min(RADIUS, size.height / 4)
  const box = <div ref={hold} testId={`ui-${picture.id}-${ready ? 'picture' : state.kind}`} role={press ? 'button' : 'img'}
    aria-label={ready ? `Open ${name}` : state.kind === 'loading' ? `${name}, loading` : state.kind === 'ask' ? `Load ${name} from ${state.host}` : `${name}. ${state.reason}${again ? '. Try again' : ''}`}
    {...(press ? { tabIndex: 0, onClick: () => press(true), onKeyDown: (e: { key?: string; preventDefault?: () => void }) => { if (e.key === 'enter' || e.key === 'space') { e.preventDefault?.(); press(false) } } } : {})}
    style={{ display: 'flex', width: size.width, height: size.height, flexShrink: 0, borderRadius: radius, overflow: 'hidden', opacity: away ? 0 : 1, backgroundColor: surfaceFill(t), ...(press ? { cursor: 'pointer', focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 2 } } : {}) }}>
    {ready && laid ? <Drawn file={state.file} name={name} size={size} radius={radius} pixels={state.size?.width ?? null} /> : ready || state.kind === 'loading' ? null : <Absent picture={picture} state={state} size={size} />}
  </div>
  if (device === 'phone') return <div style={{ display: 'flex', padding: 5, width: size.width + 10, borderRadius: phoneRadius(size.width), backgroundColor: t.variant === 'dark' ? '#3a3a3a' : '#1c1c1c' }}>{box}</div>
  if (device === 'window') return <div style={{ display: 'flex', flexDirection: 'column', width: size.width + 2, borderRadius: RADIUS, borderWidth: 1, borderColor: ink(t, t.variant === 'dark' ? 0.16 : 0.14), overflow: 'hidden' }}>
    <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 5, height: 21, paddingLeft: 9, backgroundColor: surfaceFill(t) }}>
      {[0, 1, 2].map(i => <div key={i} style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: ink(t, 0.2) }} />)}
    </div>
    {box}
  </div>
  return box
}
const phoneRadius = (width: number) => Math.round(Math.min(26, width * 0.13)) + 5

/** The picture from a copy at most twice its place wide, once its place has been on screen. */
function Drawn({ file, name, size, radius, pixels }: { file: string; name: string; size: UiPictureSize; radius: number; pixels: number | null }) {
  const outline = useOutline()
  const loop = useLoopVisibility()
  const seen = useRef(false)
  if (loop.visible) seen.current = true
  // In steps, so a window dragged wider does not ask for a new copy at every width; a small picture is used as it is.
  const files = useImageFiles(seen.current ? file : null, Math.max(720, Math.ceil(size.width / 80) * 160), pixels)
  return <div ref={loop.ref} style={{ display: 'flex', width: size.width, height: size.height, pointerEvents: 'none' }}>
    {files && <img src={files.inline} alt={name} objectFit="contain" style={{ width: size.width, height: size.height, borderRadius: radius, borderWidth: 1, borderColor: outline, pointerEvents: 'none' }} />}
  </div>
}

/** What stands in a picture's place when it cannot: its file's name, why, and what a press does. */
function Absent({ picture, state, size }: { picture: UiPicture; state: Extract<PictureState, { kind: 'ask' | 'failed' }>; size: UiPictureSize }) {
  const t = useTheme()
  const name = uiFileName(picture.src) || uiPictureName(picture)
  const act = state.kind === 'ask' ? 'Load' : state.retry ? 'Try again' : null
  const tall = size.height > 110
  // The reason wraps where there is height for it; a file's name has no place to break.
  const line = (text: string, color: string, weight?: number, wraps = false): ReactNode => <Label color={color} size={CAPTION.size} lineHeight={CAPTION.lineHeight} {...(weight ? { weight } : {})} truncate={!wraps} style={{ maxWidth: size.width - 16, textAlign: 'center', ...(wraps ? { whiteSpace: 'normal' } : {}) }}>{text}</Label>
  return <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', width: size.width, height: size.height, gap: 2, pointerEvents: 'none' }}>
    {tall && <svg source={T.image} style={{ width: 18, height: 18, marginBottom: 4, color: t.textSecondary }} />}
    {line(name, t.text, 500)}
    {line(state.kind === 'ask' ? `From ${state.host}` : state.reason, t.textSecondary, undefined, tall)}
    {act && size.height > 80 && line(act, t.text, 500)}
  </div>
}

const MODES = [{ value: 'side', label: 'Side by side' }, { value: 'over', label: 'Overlay' }]

/** Two by two, with one control for all of them. The control stands above, so what it changes never moves it. */
function Compare({ id, shown, tile, device }: { id: string; shown: readonly Shown[]; tile: (s: Shown) => TileProps; device: Device }) {
  const [mode, setMode] = useKept(`${id}:mode`, () => 'side')
  const width = useAvailable()
  const { pairs, rest } = uiComparePairs(shown.map(s => s.picture))
  const both = shown.slice(0, 2).every(s => s.state.kind === 'ready')
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 }}>
    <div style={{ display: 'flex', flexDirection: 'row' }}><Segmented size="sm" tone="neutral" testId={`ui-${id}-mode`} aria-label="How to compare" value={mode} onChange={setMode} options={MODES} /></div>
    {pairs.map((pair, i) => {
      const a = shown[i * 2]!, b = shown[i * 2 + 1]!
      const labels = uiCompareLabels(pair)
      const layout = uiComparePair(a.shape, b.shape, { width, gap: GAP, frame: FRAME[device], most: [a.most, b.most] })
      if (mode === 'over' && both) return <Overlay key={a.picture.id} id={a.picture.id} a={a} b={b} labels={labels} sizes={layout.over} />
      return <div key={a.picture.id} style={{ display: 'flex', flexDirection: layout.stacked ? 'column' : 'row', alignItems: 'flex-start', gap: layout.stacked ? ROWS : GAP, minWidth: 0 }}>
        {[a, b].map((s, side) => <div key={s.picture.id} style={{ display: 'flex', flexDirection: 'column', width: layout.side[side]!.width + FRAME[device].x, flexShrink: 0, minWidth: 0 }}>
          <SideLabel text={labels[side]!} />
          <Tile {...tile(s)} size={layout.side[side]!} />
          {s.picture.label && s.picture.caption ? <Caption picture={{ ...s.picture, label: '' }} /> : null}
        </div>)}
      </div>
    })}
    {rest.length > 0 && <Rows shown={shown.slice(-1)} tile={tile} device={device} />}
  </div>
}
function SideLabel({ text, end = false }: { text: string; end?: boolean }) {
  const t = useTheme()
  return <Label color={t.textSecondary} size={CAPTION.size} lineHeight={CAPTION.lineHeight} weight={500} style={{ whiteSpace: 'normal', marginBottom: 6, minWidth: 0, ...(end ? { textAlign: 'right' } : {}) }}>{text}</Label>
}

const KNOB = 28

/** The first picture over the second, up to a divider that goes where the pointer presses and follows it, or the arrow keys. */
function Overlay({ id, a, b, labels, sizes }: { id: string; a: Shown; b: Shown; labels: [string, string]; sizes: [UiPictureSize, UiPictureSize] }) {
  const t = useTheme()
  const c = useControls()
  const outline = useOutline()
  const renderer = useGpuixRequired()
  const [at, setAt] = useKept(`${id}:at`, () => 0.5)
  const stage = useRef<PublicInstance | null>(null), dragging = useRef(false)
  const width = Math.max(sizes[0].width, sizes[1].width), height = Math.max(sizes[0].height, sizes[1].height)
  const x = Math.round(at * width)
  const to = (px: number | undefined) => { const box = stage.current && renderer.getElementBounds?.(stage.current.id); if (box && px !== undefined) setAt(Math.max(0, Math.min(1, (px - box.x) / box.width))) }
  const step = (key: string | undefined, big: boolean): number | null => (key === 'left' || key === 'down' ? at - (big ? 0.1 : 0.02) : key === 'right' || key === 'up' ? at + (big ? 0.1 : 0.02) : key === 'home' ? 0 : key === 'end' ? 1 : null)
  const file = (s: Shown) => (s.state.kind === 'ready' ? s.state : null)
  const under = file(b), over = file(a)
  return <div style={{ display: 'flex', flexDirection: 'column', width, minWidth: 0 }}>
    <div style={{ display: 'flex', flexDirection: 'row', justifyContent: 'space-between', gap: GAP }}><SideLabel text={labels[0]} /><SideLabel text={labels[1]} end /></div>
    <div ref={stage} testId={`ui-${id}-divider`} role="slider" tabIndex={0} aria-label={`${labels[0]} over ${labels[1]}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(at * 100)} aria-valuetext={`${Math.round(at * 100)}% ${labels[0]}`}
      onMouseDown={e => { dragging.current = true; to(e.x) }} onMouseMove={e => { if (dragging.current) { if (e.pressedButton === 0) to(e.x); else dragging.current = false } }} onMouseUp={() => { dragging.current = false }} onMouseLeave={() => { dragging.current = false }}
      onKeyDown={e => { const next = step(e.key, !!e.modifiers?.shift); if (next === null) return; e.preventDefault(); setAt(Math.max(0, Math.min(1, next))) }}
      style={{ position: 'relative', display: 'flex', width, height, borderRadius: RADIUS, overflow: 'hidden', cursor: 'ew-resize', backgroundColor: t.surfaceUnder, focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 2 } }}>
      {under && <Drawn file={under.file} name={labels[1]} size={sizes[1]} radius={0} pixels={under.size?.width ?? null} />}
      <div style={{ position: 'absolute', left: 0, top: 0, width: x, height, display: 'flex', overflow: 'hidden', backgroundColor: t.surfaceUnder, pointerEvents: 'none' }}>
        {over && <Drawn file={over.file} name={labels[0]} size={sizes[0]} radius={0} pixels={over.size?.width ?? null} />}
      </div>
      <div style={{ position: 'absolute', left: 0, top: 0, width, height, borderRadius: RADIUS, borderWidth: 1, borderColor: outline, pointerEvents: 'none' }} />
      <div style={{ position: 'absolute', left: x - 1, top: 0, width: 2, height, backgroundColor: '#ffffff', boxShadow: { offsetX: 0, offsetY: 0, blurRadius: 3, spreadRadius: 0, color: 'rgba(0, 0, 0, 0.45)' }, pointerEvents: 'none' }} />
      <div style={{ position: 'absolute', left: x - KNOB / 2, top: Math.round((height - KNOB) / 2), width: KNOB, height: KNOB, borderRadius: KNOB / 2, display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'center', backgroundColor: '#ffffff', boxShadow: { offsetX: 0, offsetY: 1, blurRadius: 5, spreadRadius: 0, color: 'rgba(0, 0, 0, 0.35)' }, pointerEvents: 'none' }}>
        <svg source={T.chevronLeft} style={{ width: 12, height: 12, color: '#333333' }} /><svg source={T.chevronRight} style={{ width: 12, height: 12, color: '#333333' }} />
      </div>
    </div>
  </div>
}
