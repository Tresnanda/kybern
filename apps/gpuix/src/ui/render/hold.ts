// While one part of a block moves (a slider dragged, a chart pointed at, a clock ticking), the parts beside it are held: each
// is a cached native view that replays its last paint (native/README.md, "Cached views"), so a frame costs the part that moved
// and not the whole reply.
//
//   a part's node changes, or the pointer moves over a chart ─► again within HOLD_MS ─► hold the others at their height
//   nothing for HOLD_MS, or a scroll ─► let go
//
// Held only while something moves, because a view that scrolls is never replayed and lays itself out again every frame. And only
// parts that cannot change by themselves: a cached view keeps the height it was given.
import { useEffect, useReducer, useState } from 'react'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import type { UiNode } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { PATCHED_NATIVE } from '../../native/local-build.ts'
import type { Theme } from '../../theme.ts'

/** Past a second, so a block that counts seconds stays held between two of them. */
const HOLD_MS = 1500
/** A part that changed this recently may not have been painted at its new height yet. */
const PAINTED_MS = 250

/** What keeps its height until its node changes. The rest opens, loads or takes clicks: a click is lost when its press and its
 *  release land in different views. */
const STILL = new Set(['Slider', 'Card', 'Grid', 'Stack', 'Callout', 'Table', 'Row', 'Cell', 'Chart', 'Stat', 'List', 'Item', 'Timeline', 'Event', 'Progress', 'Meter', 'Heading', 'Text', 'Badge', 'Icon', 'Kbd', 'Divider', 'Spacer'])
/** Few enough native nodes that a view of its own would cost more than it saves. */
const SMALL = new Set(['Heading', 'Text', 'Badge', 'Icon', 'Kbd', 'Divider', 'Spacer', 'Stat', 'Progress', 'Meter'])
/** A longer table may open in place (`table.tsx`). */
const TABLE_ROWS = 16

const isStill = (node: UiNode): boolean => node.kind === 'text' || (node.kind === 'element' && STILL.has(node.type) && !node.props.onClick && !node.props.onSelect
  && !(node.type === 'Table' && (node.children.length > TABLE_ROWS || (Array.isArray(node.props.rows) && node.props.rows.length > TABLE_ROWS))) && node.children.every(isStill))
export const canHold = (nodes: readonly UiNode[]) => nodes.every(isStill) && nodes.some(node => node.kind === 'element' && !SMALL.has(node.type))
/** A part that answers the pointer without its node changing. */
export const isPointedAt = (node: UiNode): boolean => node.kind === 'element' && (node.type === 'Chart' || node.children.some(isPointedAt))

export interface HoldPart { key: string; nodes: readonly UiNode[] }
interface Track { nodes: readonly UiNode[]; changed: number; /** Set while held. */ height?: number }
const same = (a: readonly UiNode[], b: readonly UiNode[]) => a === b || (a.length === b.length && a.every((node, i) => node === b[i]))

/** Which parts are held, and at what height. Times are the caller's; `heightOf` reads a part as it was last painted. */
export class Hold {
  private tracks = new Map<string, Track>()
  private last = -Infinity
  private place: readonly unknown[] = []
  held = false
  constructor(private heightOf: (key: string) => number | undefined) {}

  height(key: string) { return this.tracks.get(key)?.height }

  /** The parts of this render. `place`: what else their heights depend on. */
  update(parts: readonly HoldPart[], place: readonly unknown[], now: number) {
    if (place.some((value, i) => value !== this.place[i])) {
      this.place = place
      this.letGo()
      for (const track of this.tracks.values()) track.changed = now
    }
    let moved = false
    for (const part of parts) {
      const track = this.tracks.get(part.key)
      if (!track) this.tracks.set(part.key, { nodes: part.nodes, changed: now })
      else if (!same(track.nodes, part.nodes)) { this.tracks.set(part.key, { nodes: part.nodes, changed: now }); moved = true }
    }
    if (this.tracks.size > parts.length) for (const key of [...this.tracks.keys()]) if (!parts.some(part => part.key === key)) this.tracks.delete(key)
    if (moved) this.move(now)
  }

  /** The pointer moved over a part. True when that changed what is held. */
  point(key: string, now: number): boolean {
    const track = this.tracks.get(key)
    if (!track) return false
    const loose = track.height !== undefined
    delete track.height
    track.changed = now
    return this.move(now) || loose
  }

  /** The first change is a click like any other; one more soon after is a movement. */
  private move(now: number): boolean {
    const again = now - this.last < HOLD_MS
    this.last = now
    if (!again) return false
    let more = false
    for (const [key, track] of this.tracks) {
      if (track.height !== undefined || now - track.changed < PAINTED_MS || !canHold(track.nodes)) continue
      const height = this.heightOf(key)
      if (height) { track.height = height; this.held = more = true }
    }
    return more
  }

  /** How long until nothing has moved for `HOLD_MS`. */
  left(now: number) { return this.last + HOLD_MS - now }
  letGo() {
    this.held = false
    for (const track of this.tracks.values()) delete track.height
  }
  scroll() { this.last = -Infinity; this.letGo() }
}

interface Handlers { box: (box: PublicInstance | null) => void; onMove: () => void }

/** For each part its box's ref, the height it is held at, and what to call when the pointer or a wheel moves over it. */
export function useHold(parts: readonly HoldPart[], on: boolean, width: number, theme: Theme) {
  const renderer = useGpuixRequired()
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  const [{ hold, handlers, onScroll }] = useState(() => {
    const boxes = new Map<string, PublicInstance>(), made = new Map<string, Handlers>()
    const hold = new Hold(key => { const box = boxes.get(key); return box && renderer.getElementBounds?.(box.id)?.height })
    return {
      hold,
      onScroll: () => { if (hold.held) { hold.scroll(); redraw() } },
      handlers: (key: string) => {
        let mine = made.get(key)
        if (!mine) made.set(key, mine = { box: box => { if (box) boxes.set(key, box); else { boxes.delete(key); made.delete(key) } }, onMove: () => { if (hold.point(key, performance.now())) redraw() } })
        return mine
      },
    }
  })
  if (on) hold.update(parts, [width, theme], performance.now())
  const { held } = hold
  useEffect(() => {
    if (!held) return
    let timer: ReturnType<typeof setTimeout>
    const wait = () => { timer = setTimeout(() => { if (hold.left(performance.now()) > 0) wait(); else { hold.letGo(); redraw() } }, Math.max(50, hold.left(performance.now()))) }
    wait()
    return () => clearTimeout(timer)
  }, [held, hold])
  return (key: string) => (on && PATCHED_NATIVE ? { ...handlers(key), height: hold.height(key), onScroll: held ? onScroll : undefined } : undefined)
}
