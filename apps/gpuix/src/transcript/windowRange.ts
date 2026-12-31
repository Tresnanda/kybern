import {pixelWindowRange as transcriptWindowRangeBy} from '../kit/windowRange.ts'
export {pixelWindowRange as transcriptWindowRangeBy} from '../kit/windowRange.ts'

/** Fill by pixels, including the partially scrolled first row and native overdraw.
 * Zero-height image/gap slots are valid; they must not stop forward progress. */
export function transcriptWindowRange(heights: readonly number[], anchor: number, offset: number, viewport: number, overdraw = 1536) {
  return transcriptWindowRangeBy(heights.length, index => heights[index] ?? 160, anchor, offset, viewport, overdraw)
}

/** Whether row `target` is inside the viewport, walking only the rows on screen. `anchor` is the first visible row and `offset`
 * how far it is scrolled; past the last row it means the list follows its end, so the walk starts there, above the `tail` of free space under the last row. */
export function transcriptRowOnScreen(count: number, height: (index: number) => number, target: number, anchor: number, offset: number, viewport: number, tail = 0): boolean {
  if (target < 0 || target >= count) return false
  if (anchor >= count) {
    // Less than a pixel is rounding: that row isn't painted.
    for (let index = count - 1, filled = tail; index >= 0 && filled < viewport - 1; filled += height(index--)) if (index === target) return true
    return false
  }
  for (let index = anchor, filled = -Math.abs(offset); index < count && filled < viewport; filled += height(index++)) if (index === target) return true
  return false
}
