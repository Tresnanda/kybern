// A video's position: a thin track that fills as it plays, its handle there while the pointer or the keyboard is on it. A
// press jumps there and a drag follows the pointer anywhere in the window. The kit's `Slider` picks among whole steps and
// is made for settings; this one is continuous and moves by itself many times a second, so it stays quiet.
import { useEffect, useRef, useState } from 'react'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { observeElementBounds } from '../native/layout.ts'
import { followPointer, releasePointer } from '../kit/Resize.tsx'
import { useControls } from '../kit/controls.ts'
import { ink, useTheme } from '../ui.tsx'

const HANDLE = 12, TRACK = 4, HEIGHT = 28

export function Scrubber({ value, max, step, onDrag, onCommit, 'aria-label': label, ariaValueText }: {
  value: number; max: number
  /** How far an arrow key moves. */
  step: number
  onDrag: (value: number) => void
  onCommit: (value: number) => void
  'aria-label': string
  ariaValueText: string
}) {
  const t = useTheme(), c = useControls(), renderer = useGpuixRequired()
  const track = useRef<PublicInstance | null>(null)
  const [width, setWidth] = useState(0)
  const [hover, setHover] = useState(false), [focus, setFocus] = useState(false)
  const drag = useRef<number | null>(null), captured = useRef(false)
  const [held, setHeld] = useState(false)
  useEffect(() => track.current ? observeElementBounds(renderer, track.current.id, e => { const next = e.rect?.width; if (next !== undefined) setWidth(old => Math.abs(old - next) < 0.5 ? old : next) }) : undefined, [renderer])
  const move = (x: number | undefined) => {
    const box = track.current ? renderer.getElementBounds?.(track.current.id) : null
    if (!box || x === undefined || !max) return
    drag.current = Math.min(1, Math.max(0, (x - box.x) / Math.max(1, box.width))) * max
    onDrag(drag.current)
  }
  const end = () => {
    const at = drag.current
    if (at === null) return
    drag.current = null; setHeld(false)
    onCommit(at)
  }
  // The window's pointer layer outlives the render that started the drag.
  const latest = useRef({ move, end })
  latest.current = { move, end }
  useEffect(() => () => { if (captured.current) releasePointer() }, [])
  const at = max > 0 ? Math.min(1, Math.max(0, value / max)) * width : 0
  return <div ref={track} testId="video-scrubber" role="slider" tabIndex={0} aria-label={label} aria-valuemin={0} aria-valuemax={Math.round(max)} aria-valuenow={Math.round(value)} aria-valuetext={ariaValueText}
    onMouseEnter={() => setHover(true)} onMouseLeave={() => { setHover(false); if (!captured.current) end() }}
    onFocus={() => setFocus(true)} onBlur={() => setFocus(false)}
    onMouseDown={e => { setHeld(true); move(e.x); captured.current = followPointer({ cursor: 'pointer', move: point => latest.current.move(point.x), end: () => { captured.current = false; latest.current.end() } }) }}
    onMouseMove={e => { if (drag.current !== null && e.pressedButton === 0) move(e.x) }}
    onMouseUp={e => { if (drag.current === null) return; move(e.x); if (captured.current) releasePointer(); else end() }}
    onKeyDown={e => {
      const to = e.key === 'left' || e.key === 'down' ? value - step : e.key === 'right' || e.key === 'up' ? value + step : e.key === 'home' ? 0 : e.key === 'end' ? max : null
      if (to === null) return
      e.preventDefault(); e.stopPropagation?.()
      onCommit(Math.min(max, Math.max(0, to)))
    }}
    style={{ position: 'relative', flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 48, height: HEIGHT, borderRadius: 6, cursor: 'pointer', focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } }}>
    <div style={{ position: 'absolute', left: 0, top: (HEIGHT - TRACK) / 2, width: '100%', height: TRACK, borderRadius: TRACK / 2, backgroundColor: ink(t, 0.14), pointerEvents: 'none' }} />
    <div style={{ position: 'absolute', left: 0, top: (HEIGHT - TRACK) / 2, width: at, height: TRACK, borderRadius: TRACK / 2, backgroundColor: t.text, pointerEvents: 'none' }} />
    {(hover || focus || held) && <div style={{ position: 'absolute', left: Math.min(width - HANDLE, Math.max(0, at - HANDLE / 2)), top: (HEIGHT - HANDLE) / 2, width: HANDLE, height: HANDLE, borderRadius: HANDLE / 2, backgroundColor: t.text, pointerEvents: 'none' }} />}
  </div>
}
