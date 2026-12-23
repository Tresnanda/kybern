// A continuous integer slider: a 160 × 4 track, an accent fill and a 16 px white thumb, with the value beside it. With
// `fill` the track takes the row's free width instead (at least 96), measured once per layout change.
//
// Ported from Synara, apps/web/src/components/ThemePackEditor.tsx (`ThemeSlider`) (MIT License):
//   Copyright (c) 2026 T3 Tools Inc.
//   Copyright (c) 2026 Emanuele Di Pietro
// Full notice: THIRD_PARTY_NOTICES.md at the repository root.
//
// Pointer: a press jumps to the pointer, or takes the thumb where it was gripped, and a drag follows it anywhere in the window
// (`followPointer`); releasing commits. The thumb stays under the pointer between steps, which are far apart on a wide track, and
// eases to the step it is over once let go; with `detents` it goes from tick to tick. It and the fill move by `paintTransform`:
// a drag lays out nothing. `onChange` runs when the step changes (the caller throttles it), `onCommit` on release or a key.
// Hover and press feedback are instant, and so are keys: this is a control used a hundred times a day. Keys: ←/↓ −1, →/↑ +1, Shift ±10, Home/End min/max. Each key shows its value at once and goes
// through `onChange`; a run of keys (a held arrow) commits once, 250 ms after the last, or when focus leaves.
//
// `detents`: every integer from `min` to `max` is a stop with a 2 × 4 tick under the rail (Interface size's eight
// steps). `limit`: the largest value that can be chosen; the rail past it is dashed and its ticks faint, and the thumb
// stops there (sizes that do not fit the display).
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { useEffect, useRef, useState } from 'react'
import { observeElementBounds } from '../native/layout.ts'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { DURATION, EASE } from '../motion/tokens.ts'
import { Label, REDUCED_MOTION, ink, useTheme } from '../ui.tsx'
import { followPointer, releasePointer } from './Resize.tsx'
import { useFocusRing } from './Switch.tsx'
import { useControls } from './controls.ts'

const FIXED_TRACK = 160
const THUMB = 16
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

const DASH = 4, GAP = 3
const THUMB_SHADOW = [{ offsetX: 0, offsetY: 0, blurRadius: 0, spreadRadius: 0.5, color: 'rgba(0, 0, 0, 0.25)' }, { offsetX: 0, offsetY: 1, blurRadius: 3, spreadRadius: 0, color: 'rgba(0, 0, 0, 0.3)' }]

export function Slider({ value, min, max, onChange, onCommit, valueLabel, muted = false, 'aria-label': label, ariaValueText, disabled = false, testId, detents = false, limit, fill: grow = false, width: given, bare = false }: {
  value: number; min: number; max: number
  /** The track takes the free width of its row instead of 160. */
  fill?: boolean
  /** With `fill`: the width the track is about to get, so it draws right before (and without) its first measurement. */
  width?: number
  /** No value beside the track: the caller shows it (`valueLabel` is then unused). */
  bare?: boolean
  /** A tick under the rail at each integer stop. */
  detents?: boolean
  /** The largest value that can be chosen (default `max`); the rest of the rail reads as unavailable. */
  limit?: number
  /** Live, on every move; the caller throttles it. */
  onChange: (value: number) => void
  /** Release, or the end of a run of key presses. */
  onCommit: (value: number) => void
  valueLabel: string
  /** Auto: the fill and the value read as inactive. */
  muted?: boolean
  'aria-label': string
  ariaValueText: string
  disabled?: boolean
  testId?: string
}) {
  const t = useTheme()
  const c = useControls()
  const { renderer } = useGpuix()
  const top = Math.min(max, Math.max(min, limit ?? max))
  const track = useRef<PublicInstance | null>(null)
  const [measured, setMeasured] = useState<number | null>(null)
  useEffect(() => {
    const id = track.current?.id
    if (!grow || !renderer || id === undefined) return
    return observeElementBounds(renderer, { id }, (e) => { if (e.rect) setMeasured((old) => (old !== null && Math.abs(old - e.rect!.width) < 0.5 ? old : e.rect!.width)) })
  }, [grow, renderer])
  const TRACK = grow ? Math.max(THUMB * 2, measured ?? given ?? FIXED_TRACK) : FIXED_TRACK
  const x = (v: number) => THUMB / 2 + ((v - min) / (max - min)) * (TRACK - THUMB)
  const focus = useFocusRing()
  // A press and its release can arrive in one tick, before the drag state re-renders.
  const dragging = useRef<number | null>(null)
  const [drag, setDrag] = useState<number | null>(null)
  const shown = drag ?? value
  /** Where the thumb is held, 0–1, between steps too; null when nobody holds it. */
  const [held, setHeld] = useState<number | null>(null)
  /** Let go: the thumb travels to its step. Everything else places it at once. */
  const [settling, setSettling] = useState(false)
  /** From the pointer to the middle of the thumb it took hold of. */
  const grip = useRef(0)
  const captured = useRef(false)
  const ratio = held ?? (shown - min) / (max - min)
  const fill = muted ? t.textTertiary : c.slider.fill
  // Key steps not yet committed: a held arrow repeats ~30 times a second, and each commit saves and rebuilds the theme.
  const keyed = useRef<number | null>(null)
  const keyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const commit = useRef(onCommit)
  commit.current = onCommit
  const flushKeys = () => {
    clearTimeout(keyTimer.current)
    const next = keyed.current
    if (next === null) return
    keyed.current = null
    setDrag(null)
    commit.current(next)
  }
  useEffect(() => () => flushKeys(), [])

  /** The pointer's place on the track, 0–1 up to `limit`; null when it cannot be told. */
  const place = (x: number | undefined) => {
    const bounds = track.current ? renderer?.getElementBounds?.(track.current.id) : null
    return bounds && x !== undefined ? { at: Math.min((top - min) / (max - min), clamp((x + grip.current - bounds.x - THUMB / 2) / (bounds.width - THUMB), 0, 1)), room: bounds.width - THUMB } : null
  }
  const move = (x: number | undefined) => {
    const now = place(x)
    if (now && !detents) setHeld(now.at)
    const next = now ? Math.min(top, Math.round(min + now.at * (max - min))) : dragging.current ?? value
    if (next === dragging.current) return
    dragging.current = next
    setDrag(next)
    onChange(next)
  }
  const press = (x: number | undefined) => {
    grip.current = 0
    const pointer = place(x), thumb = (value - min) / (max - min)
    if (pointer && Math.abs(pointer.at - thumb) * pointer.room <= THUMB / 2) grip.current = (thumb - pointer.at) * pointer.room
    setSettling(false)
    move(x)
    captured.current = followPointer({ cursor: 'pointer', move: (point) => latest.current.move(point.x), end: () => { captured.current = false; latest.current.end() } })
  }
  const end = () => {
    const next = dragging.current
    if (next === null) return
    dragging.current = null
    setSettling(true)
    setHeld(null)
    setDrag(null)
    onCommit(next)
  }
  // The layer outlives the render that started the drag; the handlers it calls are the newest.
  const latest = useRef({ move, end })
  latest.current = { move, end }
  useEffect(() => () => { if (captured.current) releasePointer() }, [])

  const slides = PATCHED_NATIVE
  const slid = (translateX: number) => (slides ? { paintTransform: { initial: false as const, animate: { translateX }, transition: { duration: settling && !REDUCED_MOTION ? DURATION.quick : 0, ease: [...EASE.out] as [number, number, number, number] } } } : {})

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12, opacity: disabled ? 0.45 : 1, ...(grow ? { flexGrow: 1, flexShrink: 1, minWidth: 0 } : {}) }}>
      <div
        ref={(el) => { track.current = el }}
        testId={testId}
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={shown}
        aria-valuetext={ariaValueText}
        aria-disabled={disabled || undefined}
        onMouseDown={(e) => { focus.handlers.onMouseDown(); if (!disabled) press(e.x) }}
        onMouseMove={(e) => { if (dragging.current !== null && e.pressedButton === 0) move(e.x) }}
        onMouseUp={(e) => { if (dragging.current === null) return; move(e.x); if (captured.current) releasePointer(); else end() }}
        onMouseLeave={() => { if (!captured.current) end() }}
        onFocus={focus.handlers.onFocus}
        onBlur={() => { flushKeys(); focus.handlers.onBlur() }}
        onKeyDown={(e) => {
          if (disabled) return
          const step = (e.modifiers?.shift ? 10 : 1) * (e.key === 'right' || e.key === 'up' ? 1 : e.key === 'left' || e.key === 'down' ? -1 : 0)
          const from = keyed.current ?? value
          const next = e.key === 'home' ? min : e.key === 'end' ? top : step ? clamp(from + step, min, top) : null
          if (next === null) return
          e.preventDefault()
          focus.keyed()
          if (next === from) return
          keyed.current = next
          setSettling(false)
          setDrag(next)
          onChange(next)
          clearTimeout(keyTimer.current)
          keyTimer.current = setTimeout(flushKeys, 250)
        }}
        style={{ position: 'relative', ...(grow ? { flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 96 } : { width: TRACK, flexShrink: 0 }), height: 28, borderRadius: 8, cursor: disabled ? 'default' : 'pointer', ...(disabled ? {} : { focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } }) }}
      >
        {/* The parts paint fills, which would take the press from the track. */}
        <div style={{ position: 'absolute', left: 0, top: 12, width: top < max ? x(top) : TRACK, height: 4, borderRadius: 2, backgroundColor: c.slider.track, pointerEvents: 'none' }} />
        {top < max && Array.from({ length: Math.ceil((TRACK - x(top) - GAP) / (DASH + GAP)) }, (_, i) => {
          const left = x(top) + GAP + i * (DASH + GAP)
          return <div key={`dash${i}`} style={{ position: 'absolute', left, top: 12, width: Math.min(DASH, TRACK - left), height: 4, borderRadius: 1, backgroundColor: ink(t, 0.12), pointerEvents: 'none' }} />
        })}
        {detents && Array.from({ length: max - min + 1 }, (_, i) => <div key={`tick${i}`} style={{ position: 'absolute', left: x(min + i) - 1, top: 18, width: 2, height: 4, borderRadius: 1, backgroundColor: ink(t, min + i > top ? 0.08 : 0.25), pointerEvents: 'none' }} />)}
        <div style={{ position: 'absolute', left: 0, top: 12, width: TRACK, height: 4, borderRadius: 2, overflow: 'hidden', pointerEvents: 'none' }}>
          <div {...slid(THUMB / 2 + ratio * (TRACK - THUMB) - TRACK)} style={{ position: 'absolute', left: slides ? 0 : THUMB / 2 + ratio * (TRACK - THUMB) - TRACK, top: 0, width: TRACK, height: 4, borderRadius: 2, backgroundColor: fill, pointerEvents: 'none' }} />
        </div>
        <div {...slid(ratio * (TRACK - THUMB))} style={{ position: 'absolute', left: slides ? 0 : ratio * (TRACK - THUMB), top: 6, width: THUMB, height: THUMB, borderRadius: THUMB / 2, backgroundColor: '#ffffff', boxShadow: THUMB_SHADOW, pointerEvents: 'none' }} />
      </div>
      {!bare && <div style={{ display: 'flex', width: 40, justifyContent: 'flex-end', flexShrink: 0 }}><Label color={t.textTertiary} size={13} lineHeight={18} style={{ fontVariantNumeric: 'tabular-nums' } as never}>{valueLabel}</Label></div>}
    </div>
  )
}
