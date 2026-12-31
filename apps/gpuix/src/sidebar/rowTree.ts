// Where the lines between a thread and its agents run in a sidebar row (`../tree/geometry.ts` cuts them into pieces).
import { TICK_GAP, type TreeShape } from '../tree/geometry.ts'
import { ARROW_X, INSET, MARK_X } from './rowStyle.ts'

/** How far each level of agents steps in. */
export const STEP = 20
/**
 * Tree connectors for a nested row (`../tree`), in the row box's coordinates (the `INSET` padding included). A parent hangs its
 * children from a stem under the arrow that opens them; each child's tick stops 3px short of its own mark, or of its arrow when it
 * has children of its own, and the last child ends the stem in the elbow. `anchor` is the title's centre line.
 */
export function rowTree({ depth, last, rails, open, toggle, anchor }: { depth: number; last: boolean; rails: number; open: boolean; toggle: boolean; anchor: number }): TreeShape {
  const stem = (level: number) => INSET.paddingLeft + ARROW_X + level * STEP
  const outer: number[] = []
  for (let level = 0; level < depth - 1; level++) if (rails & (1 << level)) outer.push(stem(level))
  return {
    anchor,
    rails: outer,
    ...(depth > 0 ? { branch: { x: stem(depth - 1), joint: 'node', last, tickEnd: (toggle ? stem(depth) - 4 : INSET.paddingLeft + MARK_X + 1 + depth * STEP) - TICK_GAP } } : {}),
    // Under the 12px arrow, a hairline gap below its glyph.
    ...(open ? { below: { x: stem(depth), from: anchor + 6 + TICK_GAP } } : {}),
  }
}
