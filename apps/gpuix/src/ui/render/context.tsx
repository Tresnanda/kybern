// What every Kybern UI renderer can reach: the block's session (reader events go to `dispatch`), the host (a `Choice`
// with no handler replies through it), the thread the block belongs to (project components read through it) and the
// block's laid-out width. One provider per block (`UiBlockView`). The type and spacing scales live here too.
import { createContext, useContext, useEffect, useRef, useState } from 'react'
import type { UiHostAction, UiJson } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import type { UiBlockReplies } from '../../../../../packages/kybern-client/src/ui/replies.ts'
import { uiSeriesStep } from '../../../../../packages/kybern-client/src/ui/hues.ts'
import type { UiAction } from '../host.ts'
import { FONT_UI, type Theme } from '../../theme.ts'

export interface UiRenderContext {
  dispatch(handler: string, args: UiJson[]): void
  act(action: UiAction): void
  /** The thread whose reply holds the block: `File`, `Diff`, `Pr`… read through it. Null in the gallery. */
  threadId: string | null
  machineId?: string
  /** The block's own width (a good guess before the first layout). Parts read theirs from `useAvailable`. */
  width: number
  /** False in a static capture: controls draw, nothing dispatches. */
  interactive: boolean
  /** Calls back when the block's code acted (copied, replied), so the control that asked can say so. Returns the unsubscribe. */
  onActed?(listener: (kind: UiHostAction['kind']) => void): () => void
  /** What the reader set in this block's own widgets (the open step, tab, disclosure), kept with its session: it outlives the
   *  row, so a scroll away and back, or the live reply settling, changes nothing. */
  kept?: Map<string, unknown>
  /** The fence's own text so far: `Image` loads by itself only what it names (`uiImageAccess`). A function, so a streaming
   *  block does not re-render every node that reads this context. */
  source?: () => string
  /** Where there is no thread to read pictures through (the galleries): a fixture's picture as a file, or null. */
  picture?: (src: string) => string | null
  /** The block's answers, from the conversation: a `Choice` opens settled on its own (`answeredOption`). Undefined where there
   *  is no conversation to read (the gallery). */
  replies?: UiBlockReplies | null
  /** False when the thread takes no messages (archived, a subagent's): nothing here can reply. */
  canReply?: boolean
}

const fallback: UiRenderContext = { dispatch() {}, act() {}, threadId: null, width: 0, interactive: false }
export const UiContext = createContext<UiRenderContext>(fallback)
export const useUi = () => useContext(UiContext)

/** `useState` for a widget's own state, kept with the block's session under `key` (the node's id and a word). */
export function useKept<T>(key: string, initial: () => T): [T, (value: T) => void] {
  const { kept } = useUi()
  const [value, setValue] = useState<T>(() => (kept?.has(key) ? (kept.get(key) as T) : initial()))
  return [value, next => { kept?.set(key, next); setValue(next) }]
}

/** How long after a press the block's code may still be answering it. */
const ANSWERS_MS = 1400
/** Runs `then` when the block's code does `kind` because of this control's press. Returns what to call on that press. */
export function useActed(kind: UiHostAction['kind'], then: () => void): () => void {
  const { onActed } = useUi()
  const pressed = useRef(0), latest = useRef(then)
  latest.current = then
  useEffect(() => onActed?.(acted => { if (acted === kind && Date.now() - pressed.current < ANSWERS_MS) { pressed.current = 0; latest.current() } }), [onActed, kind])
  return () => { pressed.current = Date.now() }
}

/** The kit's 4 pt spacing words. `gap` props take only these. */
export const GAP = { none: 0, xs: 4, sm: 8, md: 12, lg: 16, xl: 24 } as const
export type GapWord = keyof typeof GAP
export const GAP_WORDS = Object.keys(GAP) as GapWord[]

/**
 * The type scale. Prose is the transcript's 14; `sm` is the 13 of the kit's controls and tables; captions (a stat's label, a
 * row's detail) are 12 and chart axes 11. Nothing a reader needs is set in the tertiary ink (2.7:1 in light).
 */
export const TEXT_SIZE = {
  sm: { size: 13, lineHeight: 19 },
  md: { size: 14, lineHeight: 22 },
  lg: { size: 17, lineHeight: 25 },
} as const
export const CAPTION = { size: 12, lineHeight: 17 } as const
/** Sizes step by a clear ratio from the 14 px prose, and stay under the reply's own H1 (24.5) and H2 (21.7). */
export const HEADING = {
  1: { size: 22, lineHeight: 28, weight: 650 },
  2: { size: 17, lineHeight: 23, weight: 600 },
  3: { size: 14, lineHeight: 20, weight: 600 },
} as const
/** A heading that is only a figure (a timer): the block's hero. */
export const HERO = { size: 44, lineHeight: 52, weight: 600 } as const
export const VALUE = { size: 24, lineHeight: 30, weight: 600 } as const
/** The line a figure of each size stands on (`FIGURE_SIZES`). */
export const VALUE_LINE: Record<number, number> = { 24: 30, 20: 28, 17: 24 }
/** Fields and menus keep a readable width in a wide reply, and fill a column. */
export const FIELD_WIDTH = 360
/** The space between parts that are one group, and between two groups. */
export const NEAR = 10, GROUP = 20

export const UI_FONT = FONT_UI

/** Series colours for charts: blue first, then hues that stay apart for colour-blind readers, stepped per theme and
 *  checked with the dataviz validator (light: lightness, chroma and CVD pass, orange and yellow below 3:1 contrast, so
 *  every chart names its values in text). The last two slots are spares. */
const SERIES = {
  light: ['#257de0', '#f47230', '#00a383', '#d99500', '#d9609a', '#6a4ce2', '#7a7a7a', '#008a17'],
  dark: ['#4a9bf0', '#e76624', '#14b896', '#d28e05', '#e66aa3', '#9887ef', '#9c9c9c', '#2fb544'],
} as const
/** A series among `count`: up to three are steps of one hue (`hues.ts`), unless Increase contrast asks for more than lightness. */
export const chartColor = (t: Theme, index: number, count: number) => (t.contrast ? undefined : uiSeriesStep(t.variant, index, count)) ?? seriesColor(t, index)
export const seriesColor = (t: Theme, index: number) => SERIES[t.variant === 'dark' ? 'dark' : 'light'][index % 8]!
