// How a part's shape follows the width it is given: pure arithmetic over estimated text widths, so a part draws right on its first
// frame and a test can ask the same question. One order everywhere: side by side; standing closer; the icon above the words; fewer
// columns, leaving no stray; one column in a form made for one.
import { textWidth } from './width.tsx'

/** `textWidth` runs within a few percent of the font. */
const SAFE = 1.04

/** The widest word. A path or an address may break at its slashes. */
export const longestWord = (text: string, size: number, weight = 400): number => text.split(/\s+/).flatMap(word => (word.length > 16 ? word.split(/(?<=[/?])/) : [word])).reduce((most, word) => Math.max(most, textWidth(word, size, weight)), 0)

/** How many lines a text takes in `width`, its words whole. */
export function linesOf(text: string, size: number, weight: number, width: number): number {
  const words = text.trim().split(/\s+/)
  if (!words[0]) return 0
  const space = textWidth(' ', size, weight)
  let lines = 1, at = 0
  for (const word of words) {
    const wide = textWidth(word, size, weight) * SAFE
    if (at && at + space + wide > width) { lines++; at = wide } else at += (at ? space : 0) + wide
  }
  return lines
}
/** Its words are whole, and it is a line or two, or wide enough to be read as prose. */
const PROSE = 170
const reads = (text: string, size: number, weight: number, width: number) => longestWord(text, size, weight) * SAFE <= width && (width >= PROSE || linesOf(text, size, weight, width) <= 2)

/** The longest line of prose, 60 to 75 characters. A text a few words longer stays on its line: a lone word under it reads worse. */
export const measureOf = (text: string, size: number, weight = 400): number | undefined => (textWidth(text, size, weight) <= size * 45 ? undefined : size * 38)

/** How many columns `count` cells may take, most first. Every row is full, or one cell short of it: three cards are three or one, four
 *  are never three and a stray. A set too long for its last row to matter takes any count, and two columns the agent asked for stand. */
export function columnSteps(count: number, most: number, asked?: number): number[] {
  const from = Math.max(1, Math.min(count, asked ?? most))
  return Array.from({ length: from }, (_, i) => from - i).filter(c => c === 1 || count > 7 || count % c === 0 || (c > 2 && count % c === c - 1) || (c === 2 && asked === 2))
}

// ─── Cards ────────────────────────────────────────────────────────────────

export const TILE = 28, TILE_GAP = 12
/** The chosen card's mark and the space before it: kept free in every card to press, so choosing moves no word. */
export const MARK_ROOM = 26
export interface CardParts { title: string; subtitle: string; icon: boolean; press: boolean; /** What its content wants, 0 for none. */ content: number }
/** `beside`: the icon leads the words. `above`: it stands over them. `row`: one of a column, the compact form. */
export type CardShape = 'beside' | 'above' | 'row'
export interface CardLayout { columns: number; gap: number; pad: number; shape: CardShape; /** Every head is a line or two of one shape: the icon stands at its middle, not on its first line. */ centred: boolean }

const wordsRoom = (card: CardParts, shape: CardShape, inner: number) => inner - (card.icon && shape !== 'above' ? TILE + TILE_GAP : 0)
/** Over the words the mark has the icon's line to itself. */
const titleRoom = (card: CardParts, shape: CardShape, inner: number) => wordsRoom(card, shape, inner) - (card.press && !(shape === 'above' && card.icon) ? MARK_ROOM : 0)
export const cardFits = (card: CardParts, shape: CardShape, inner: number) => card.content <= inner && reads(card.title, 14, 600, titleRoom(card, shape, inner)) && reads(card.subtitle, 13, 400, wordsRoom(card, shape, inner))
/** One line of title, one of subtitle, both clear of the mark. */
export const headFits = (card: CardParts, shape: CardShape, inner: number) => {
  const room = titleRoom(card, shape, inner)
  return textWidth(card.title, 14, 600) * SAFE <= room && textWidth(card.subtitle, 13) * SAFE <= room
}

/** Cards of a set share one shape. `boxed`: each draws its own edge, so it needs a padding; else a hairline parts them (`split`). */
export function fitCards(cards: readonly CardParts[], width: number, { asked, gap = 12, boxed = true, split = 41, least = boxed ? 120 : 110 }: { asked?: number; gap?: number; boxed?: boolean; split?: number; least?: number } = {}): CardLayout {
  const done = (columns: number, gap: number, pad: number, shape: CardShape, inner: number): CardLayout =>
    ({ columns, gap, pad, shape, centred: shape !== 'above' && cards.every(c => !c.subtitle === !cards[0]!.subtitle && headFits(c, shape, inner)) })
  const close = Math.min(gap, 10)
  const steps: [number, number, CardShape][] = boxed ? [[gap, 16, 'beside'], [close, 12, 'beside'], [gap, 16, 'above'], [close, 12, 'above']] : [[split, 0, 'beside'], [25, 0, 'beside'], [split, 0, 'above'], [25, 0, 'above']]
  for (const columns of columnSteps(cards.length, 4, asked)) {
    if (columns === 1) break
    for (const [between, pad, shape] of steps) {
      const cell = (width - between * (columns - 1)) / columns, inner = cell - pad * 2
      if (cell >= least && (shape === 'beside' || cards.some(c => c.icon)) && cards.every(c => cardFits(c, shape, inner))) return done(columns, between, pad, shape, inner)
    }
  }
  // One column. Cards that only name something are rows; one whose longest word has no room beside its icon stands under it.
  const row = boxed && cards.every(c => !c.content), pad = !boxed ? 0 : row || width < 360 ? 12 : 16, inner = width - pad * 2
  const shape = cards.some(c => c.icon && longestWord(c.title, 14, 600) * SAFE > titleRoom(c, 'row', inner)) ? 'above' : row ? 'row' : 'beside'
  return done(1, row ? 8 : gap, pad, shape, inner)
}

// ─── Figures ──────────────────────────────────────────────────────────────

export interface FigureParts { label: string; hint: string; /** How wide the value is at a size, and its change. */ value: (size: number) => number; delta: number }
export interface FigureLayout {
  columns: number
  /** `strip`: columns with a hairline between. `rows`: label leading, value trailing. `stacked`: rows whose values need a line of their own. */
  shape: 'strip' | 'rows' | 'stacked'
  /** The room either side of that hairline. */
  split: number
  /** One size for every value of the set. */
  size: number
  /** Changes stand under their values, in the whole strip. */
  under: boolean
  /** Every label takes as many lines, so the values stand on one line. */
  labelLines: number
}
const FIGURE = { least: 80, wide: 16, close: 11 } as const
/** A value at its full size, in a strip short of room, and in a row of its own. */
export const FIGURE_SIZES = { full: 24, close: 20, row: 17 } as const

export function fitFigures(figures: readonly FigureParts[], width: number, asked?: number, least: number = FIGURE.least): FigureLayout {
  for (const columns of columnSteps(figures.length, figures.length, asked)) {
    if (columns === 1) break
    for (const [split, size] of [[FIGURE.wide, FIGURE_SIZES.full], [FIGURE.close, FIGURE_SIZES.full], [FIGURE.close, FIGURE_SIZES.close]] as const) {
      const cell = (width - (split * 2 + 1) * (columns - 1)) / columns
      if (cell < least || !figures.every(f => f.value(size) <= cell && f.delta <= cell && reads(f.label, 12, 500, cell) && reads(f.hint, 12, 400, cell))) continue
      return { columns, shape: 'strip', split, size, under: figures.some(f => f.delta > 0 && f.value(size) + f.delta > cell), labelLines: Math.max(1, ...figures.map(f => linesOf(f.label, 12, 500, cell))) }
    }
  }
  // The value never gives way to its label, nor the label's longest word to the value.
  const size = FIGURE_SIZES.row, trails = figures.every(f => { const value = f.value(size) + f.delta; return value <= width * 0.6 && longestWord(f.label, 13, 500) * SAFE + 16 + value <= width })
  return { columns: 1, shape: trails ? 'rows' : 'stacked', split: 10, size, under: false, labelLines: 1 }
}

// ─── Drawings ─────────────────────────────────────────────────────────────

/** The smallest a label is read at, and how much larger than drawn it may stand to stay so before the drawing keeps its size instead. */
export const LABEL_LEAST = 9
const GROWN = 1.25
/** A drawing in a room of `width`: its scale, how much its labels shrink with it (each to `LABEL_LEAST` at the least), and whether it is
 *  wider than the room and pans. `label`: the size of its smallest label, 0 for none. `fit`: the scale at which it fills the room. */
export function fitDrawing(fit: number, label: number): { scale: number; pans: boolean } {
  const floor = label ? LABEL_LEAST / label : 0
  return fit * GROWN >= floor ? { scale: fit, pans: false } : { scale: floor, pans: true }
}
/** The scale of a drawing that pans: the nearest to `scale` at which the edge of the room (`edge` px from its start) cuts through something.
 *  Between two shapes it would look whole. `spans`: where its shapes and labels stand, in its own units. */
export function cutScale(scale: number, edge: number, spans: readonly { from: number; to: number }[]): number {
  const cuts = (at: number) => spans.some(s => s.from * at < edge - 6 && s.to * at > edge + 6)
  for (let step = 0; step <= 8; step++) for (const by of [1 + step * 0.04, 1 - step * 0.025]) if (cuts(scale * by)) return scale * by
  return scale
}
export const labelSize = (size: number, scale: number) => Math.max(LABEL_LEAST, Math.round(size * Math.min(1, scale) * 2) / 2)

/** Where a label `wide` px wide starts, kept inside what it belongs to: the smallest box around its anchor that can hold it, else the
 *  canvas. `at`: where its anchor puts it. */
export function settleLabel(at: number, wide: number, canvas: number, box?: { from: number; to: number }): number {
  const inside = (from: number, to: number, edge: number) => Math.max(from + edge, Math.min(to - edge - wide, at))
  if (box && box.to - box.from >= wide + 2) return at >= box.from + 1 && at + wide <= box.to - 1 ? at : inside(box.from, box.to, Math.min(4, (box.to - box.from - wide) / 2))
  return wide >= canvas ? 0 : inside(0, canvas, 0)
}

// ─── Controls ─────────────────────────────────────────────────────────────

/** A segmented control whose every label is whole: its segments' padding, or null when only a menu can say them all. */
export function fitSegments(labels: readonly string[], width: number): number | null {
  const words = labels.reduce((sum, label) => sum + textWidth(label, 13, 500), 0) * 1.02
  return [12, 10, 8, 6].find(pad => words + labels.length * pad * 2 + 4 <= width) ?? null
}

/** Parts of a row over as many lines as they need. `least`: the narrowest each may get. A part with nothing that grows keeps its place
 *  after the one before it. */
export function fitLines(least: readonly number[], width: number, gap: number): number[][] {
  const lines: number[][] = []
  let used = 0
  least.forEach((want, i) => {
    const last = lines.at(-1)
    if (last && used + gap + want <= width) { last.push(i); used += gap + want } else { lines.push([i]); used = want }
  })
  return lines
}

// ─── Tables ───────────────────────────────────────────────────────────────

export const GUTTER = 24
export interface ColumnNeed { numeric: boolean; /** On one line; the least it can be with every word whole. */ want: number; least: number }
export interface TableLayout { widths: number[]; /** The space before each column (0 for the first). */ gaps: number[]; scrolls: boolean }
const sum = (list: readonly number[]) => list.reduce((a, b) => a + b, 0)
/** Two columns closer than this read as one; words after a figure, which end and start at the same gap, need more. */
const TIGHT = 18, AFTER_FIGURE = 40, FAR = 112

/** `left` shared evenly until a column has all it wants: a name keeps its line, and the sentences beside it wrap. */
function grown(least: readonly number[], wants: readonly number[], left: number): number[] {
  const widths = [...least]
  for (let open = widths.map((_, i) => i).filter(i => wants[i]! > widths[i]!); open.length && left >= 1; open = open.filter(i => wants[i]! > widths[i]! + 0.01)) {
    const each = left / open.length
    for (const i of open) { const more = Math.min(each, wants[i]! - widths[i]!); widths[i]! += more; left -= more }
  }
  return widths
}

/** What is short gives way in this order: the gaps, then the words, which wrap; a figure never does, and a table that still does not fit
 *  scrolls. What is left over parts the columns evenly, so none stands alone at the far side of a hole. */
export function fitTable(columns: readonly ColumnNeed[], width: number): TableLayout {
  const wants = columns.map(c => c.want), least = columns.map(c => c.least)
  const base = columns.map((c, i) => (i === 0 ? 0 : !c.numeric && columns[i - 1]!.numeric ? AFTER_FIGURE : GUTTER))
  const close = base.map(gap => Math.min(gap, GUTTER)), tight = base.map(gap => (gap === AFTER_FIGURE ? 20 : Math.min(gap, TIGHT)))
  for (const gaps of [base, close]) {
    const free = width - sum(gaps) - sum(wants)
    if (free < 0) continue
    // Figures end on the table's edge. A last column of words starts where it is easy to read across to, and the rest trails it.
    const share = free / Math.max(1, columns.length - 1), figures = columns.at(-1)?.numeric
    const spread = gaps.map((gap, i) => (i === 0 ? 0 : figures ? gap + share : Math.max(gap, Math.min(FAR, gap + share))))
    const widths = [...wants]
    if (!figures && widths.length) widths[widths.length - 1]! += width - sum(spread) - sum(wants)
    return { widths, gaps: spread, scrolls: false }
  }
  // The columns close up before a word wraps.
  const left = width - sum(tight) - sum(least)
  if (left >= 0) {
    const widths = grown(least, wants, left).map(Math.floor), spare = Math.max(0, width - sum(tight) - sum(widths)), loose = sum(close) - sum(tight) || 1
    return { widths, gaps: tight.map((gap, i) => gap + Math.floor(Math.min(1, spare / loose) * (close[i]! - gap))), scrolls: false }
  }
  // It scrolls: a column of sentences still shows whole beside a little of the next. The edge cuts through a column's words, never between
  // two columns, where the table would look finished.
  const widths = wants.map(want => Math.min(want, Math.max(160, Math.min(240, width * 0.62))))
  const cuts = (more: number, share: number, px: number) => {
    let end = 0
    return widths.some((w, i) => { const from = end + (i ? close[i]! + more : 0), least = Math.max(px, w * share); end = from + w; return width - from > least && end - width > least })
  }
  // A good third of the column if some gap gives that, else enough to be seen.
  for (const [share, px] of [[0.34, 16], [0.24, 12]] as const) for (let step = 0; step <= 28; step++) for (const more of step <= 8 ? [step, -step] : [step]) {
    if (cuts(more, share, px)) return { widths, gaps: close.map((gap, i) => (i ? gap + more : 0)), scrolls: true }
  }
  return { widths, gaps: close, scrolls: true }
}
