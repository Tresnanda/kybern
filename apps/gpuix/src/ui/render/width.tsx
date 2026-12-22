// How wide a part is, known before it is laid out. The block's width is measured once (`UiBlock`); everything inside a
// block is laid out by this renderer, so each container can tell its children their width by arithmetic. A chart, a grid
// or a table then draws right on its first frame instead of measuring, drawing nothing and popping in one frame later.
import { createContext, useContext, type ReactNode, type RefObject } from 'react'
import type { PublicInstance } from '@gpuix/react'
import { useBoxWidth } from '../../usage/useBoxWidth.ts'

const Width = createContext(0)
/** The width this part was given, in px (0 only outside a block). */
export const useAvailable = () => useContext(Width)
export function Available({ width, children }: { width: number; children: ReactNode }) {
  return <Width.Provider value={Math.max(0, width)}>{children}</Width.Provider>
}

/** The given width at once, then the laid-out one (they differ only beside content whose size nobody can compute). */
export function useMeasuredWidth(): [RefObject<PublicInstance | null>, number] {
  const given = useAvailable()
  const [ref, width] = useBoxWidth()
  return [ref, width || given]
}

/** Inter's advances for ASCII 32–126, in hundredths of an em (SF's are within a few percent). */
const ADVANCE = '28 29 47 63 64 98 64 30 36 36 50 66 29 46 29 36 63 41 61 62 65 59 62 57 62 62 29 30 66 66 66 51 97 69 65 73 72 60 59 75 74 27 57 67 57 90 75 76 64 76 64 64 65 74 69 99 68 68 63 36 36 36 47 46 32 56 61 57 61 58 37 61 59 24 24 55 24 88 59 60 61 61 38 53 33 59 56 82 55 56 55 43 33 43 66'.split(' ').map(Number)
/** About how wide a line of text is, in px: enough to choose a layout, never to place a glyph. */
export function textWidth(text: string, size: number, weight = 400): number {
  let em = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    em += ADVANCE[code - 32] ?? (code < 0x2e80 ? 62 : 100)
  }
  return (em / 100) * size * (weight >= 600 ? 1.05 : weight >= 500 ? 1.025 : 1)
}

/**
 * How many columns `count` cells take when at most `fit` fit side by side. A grid that must give up columns goes to a number
 * that leaves no orphan: three cards become one column, never two and a stray.
 */
export function columnsFor(count: number, fit: number, asked?: number): number {
  const most = Math.max(1, Math.min(count, asked ?? count, Math.max(1, fit)))
  if (most >= count || count % most === 0 || (asked && most === asked)) return most
  for (let c = most; c > 1; c--) if (count % c === 0) return c
  return count <= 3 ? 1 : most
}
