// What every Kybern UI renderer can reach: the block's session (reader events go to `dispatch`), the host (a `Choice`
// with no handler replies through it), the thread the block belongs to (project components read through it) and the
// block's laid-out width. One provider per block (`UiBlockView`).
import { createContext, useContext } from 'react'
import type { UiHostAction, UiJson } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { FONT_UI, type Theme } from '../../theme.ts'

export interface UiRenderContext {
  dispatch(handler: string, args: UiJson[]): void
  act(action: UiHostAction): void
  /** The thread whose reply holds the block: `File`, `Diff`, `Pr`… read through it. Null in the gallery. */
  threadId: string | null
  machineId?: string
  /** The block's own width, for charts and drawings (0 before the first layout). */
  width: number
  /** False in a static capture: controls draw, nothing dispatches. */
  interactive: boolean
}

const fallback: UiRenderContext = { dispatch() {}, act() {}, threadId: null, width: 0, interactive: false }
export const UiContext = createContext<UiRenderContext>(fallback)
export const useUi = () => useContext(UiContext)

/** The kit's 4 pt spacing words. `gap` and `padding` props take only these. */
export const GAP = { none: 0, xs: 4, sm: 8, md: 12, lg: 16, xl: 24 } as const
export type GapWord = keyof typeof GAP
export const GAP_WORDS = Object.keys(GAP) as GapWord[]

/** `Text` sizes: the transcript's prose (`TEXT`) is `md`, its meta line `sm`. */
export const TEXT_SIZE = {
  sm: { size: 12, lineHeight: 18 },
  md: { size: 14, lineHeight: 22 },
  lg: { size: 16, lineHeight: 24 },
} as const
/** `Heading` levels, sized against the 14 px prose so a block's heading never outshouts the reply's own. */
export const HEADING = {
  1: { size: 19, lineHeight: 26, weight: 600 },
  2: { size: 16, lineHeight: 23, weight: 600 },
  3: { size: 14, lineHeight: 21, weight: 600 },
} as const

export const UI_FONT = FONT_UI

/** Series colours for charts: blue first, then hues that stay apart for colour-blind readers, stepped per theme and
 *  checked with the dataviz validator (light: lightness, chroma and CVD pass, orange and yellow below 3:1 contrast, so
 *  every chart names its values in text). The last two slots are spares. */
const SERIES = {
  light: ['#257de0', '#f47230', '#00a383', '#d99500', '#d9609a', '#6a4ce2', '#7a7a7a', '#008a17'],
  dark: ['#4a9bf0', '#e76624', '#14b896', '#d28e05', '#e66aa3', '#9887ef', '#9c9c9c', '#2fb544'],
} as const
export const seriesColor = (t: Theme, index: number) => SERIES[t.variant === 'dark' ? 'dark' : 'light'][index % 8]!
