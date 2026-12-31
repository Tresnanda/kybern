// What every sidebar row shares. Two columns: marks (a project's folder, a thread's harness) and names. Threads don't step in
// under their project; the arrow that opens a thread's agents stands in the row's margin, so it moves nothing.
import type { Theme } from '../theme.ts'
import { ink } from '../ui.tsx'

/** The sidebar's 8px inset, on each row: the virtual list ignores padding. */
export const INSET = { paddingLeft: 8, paddingRight: 8 } as const
/** Where every row's mark starts, inside the inset: a thread's stands under its project's folder. */
export const MARK_X = 12
/** The centre of the arrow before a mark, inside the inset. */
export const ARROW_X = 7
/** Where a thread's title starts: its 16px mark and an 8px gap further in. The project's name and the rows about its threads share the edge. */
export const NAME_X = MARK_X + 24
/** A 30px row with an 8px radius. */
export const ROW = { display: 'flex', alignItems: 'center', gap: 8, height: 30, flexShrink: 0, paddingLeft: MARK_X, paddingRight: 8, borderRadius: 8, cursor: 'pointer' } as const
/** A thread's row with where it runs under the title. The title's line stays where a 30px row has it, so marks, arrows and
 *  connectors don't move. */
export const PLACED_ROW = 46
/** Clear space under a two-line row, so its lines read as one thread. The agents' lines run on through it. */
export const PLACED_GAP = 6
export const PLACED = { height: PLACED_ROW, alignItems: 'flex-start', paddingTop: 5 } as const

/** Hover, and the row that is open. */
export const accent = (t: Theme) => ink(t, t.variant === 'dark' ? 0.055 : 0.045)
export const accentActive = (t: Theme) => ink(t, t.variant === 'dark' ? 0.1 : 0.08)
/** Labels rest a step below full ink, so the open row reads first; glyphs a step below their labels. */
export const resting = (t: Theme) => ink(t, t.contrast ? 1 : 0.8)
export const restingIcon = (t: Theme) => ink(t, t.contrast ? 0.85 : 0.6)
/** Rows that act on the list itself (Show more, Create coordinator): quieter than a thread, still 4.5:1. */
export const quiet = (t: Theme) => ink(t, t.contrast ? 0.85 : 0.6)
