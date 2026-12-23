import { describe, expect, test } from 'bun:test'
// First, as the app loads them: the renderers import one another.
import './index.ts'
import { assignIds, el } from '../fixture.ts'
import { spaced } from './flow.tsx'
import { cardFits, columnSteps, cutScale, fitCards, fitDrawing, fitFigures, fitLines, fitSegments, fitTable, labelSize, MARK_ROOM, settleLabel, type CardParts } from './fit.ts'
import { wantedWidth } from './layout.tsx'
import { textWidth } from './width.tsx'

const card = (title: string, subtitle = '', more: Partial<CardParts> = {}): CardParts => ({ title, subtitle, icon: true, press: true, content: 0, ...more })
const figure = (label: string, value: string, delta = 0) => ({ label, hint: '', value: (size: number) => textWidth(value, size, 600), delta })
const WIDTHS = [240, 280, 320, 380, 440, 520, 600, 680, 736]

test('columns fill their rows: three are three or one, four are never three and a stray', () => {
  expect([2, 3, 4, 5, 6].map(count => columnSteps(count, count))).toEqual([[2, 1], [3, 1], [4, 2, 1], [5, 3, 1], [6, 3, 2, 1]])
  expect(columnSteps(4, 4, 3)).toEqual([2, 1])
  expect(columnSteps(3, 3, 2)).toEqual([2, 1])
  expect(columnSteps(40, 6)).toEqual([6, 5, 4, 3, 2, 1])
})

describe('cards', () => {
  const four = [card('Tune', 'Drag inputs, see the outcome'), card('Simulate', 'Watch a drawing move'), card('Decide', 'Re-rank options by what matters'), card('Explain', 'Step through an algorithm')]
  test('give way in one order: beside, closer, the icon above, fewer columns, rows', () => {
    const three = [card('First plan', 'About a hundred'), card('Second plan', 'A message a minute'), card('Third plan', 'All of them at once')]
    const shapes = WIDTHS.map(width => { const { columns, shape } = fitCards(three, width, { asked: 3 }); return `${columns} ${shape}` })
    expect(shapes.filter((shape, i) => shape !== shapes[i - 1])).toEqual(['1 row', '3 above', '3 beside'])
    expect(fitCards(four, 638, { asked: 2 })).toMatchObject({ columns: 2, shape: 'beside', centred: true })
    expect(fitCards(four, 278, { asked: 2 })).toMatchObject({ columns: 2, shape: 'above', pad: 12 })
    expect(fitCards(four, 238, { asked: 2 })).toMatchObject({ columns: 1, shape: 'row' })
  })
  test('no word breaks, and the mark has room whichever is chosen', () => {
    const words = [card('Datenschutzgrundverordnung', 'Verantwortlichkeitsbereiche'), card('Geschwindigkeitsbegrenzung')]
    for (const width of WIDTHS) for (const set of [four, words]) {
      const { columns, gap, pad, shape } = fitCards(set, width, { asked: 2 })
      const inner = (width - gap * (columns - 1)) / columns - pad * 2
      if (columns > 1) expect(set.every(c => cardFits(c, shape, inner))).toBe(true)
      else if (shape === 'row') for (const c of set) expect(textWidth(c.title, 14, 600)).toBeLessThanOrEqual(inner - 40 - MARK_ROOM)
    }
    expect(fitCards(words, 240, { asked: 2 }).shape).toBe('above')
  })
})

describe('figures', () => {
  test('stand closer, then smaller, then in rows with their values on the edge', () => {
    const three = [figure('Requests needing disk', '0%'), figure('Memory access', 'Full speed'), figure('Requests served', '1')]
    expect(fitFigures(three, 638, 3)).toMatchObject({ columns: 3, shape: 'strip', size: 24, labelLines: 1 })
    expect(fitFigures(three, 398, 3)).toMatchObject({ columns: 3, shape: 'strip', size: 20, labelLines: 2 })
    expect(fitFigures(three, 278, 3)).toMatchObject({ columns: 1, shape: 'rows' })
  })
  test('a value or a label too long to share a line takes its own', () => {
    expect(fitFigures([figure('Best', 'Train, then a short walk'), figure('Cost', '$41')], 278).shape).toBe('stacked')
    expect(fitFigures([figure('Krankenversicherungsbeitrag', '412 €', 40), figure('Steuer', '19%')], 238).shape).toBe('stacked')
  })
})

describe('drawings', () => {
  test('labels shrink with the drawing to 9 px, then the drawing keeps its size and pans', () => {
    expect(labelSize(12, 1.4)).toBe(12)
    expect(labelSize(12, 0.6)).toBe(9)
    expect(fitDrawing(0.65, 12)).toEqual({ scale: 0.65, pans: false })
    expect(fitDrawing(0.5, 12)).toEqual({ scale: 0.75, pans: true })
    expect(fitDrawing(0.3, 0)).toEqual({ scale: 0.3, pans: false })
  })
  test('one that pans is cut through a shape, not between two', () => {
    const spans = [{ from: 130, to: 268 }, { from: 322, to: 352 }], scale = cutScale(0.75, 226, spans)
    expect(spans.some(s => s.from * scale < 226 && s.to * scale > 226)).toBe(true)
    expect(Math.abs(scale - 0.75)).toBeLessThan(0.15)
    expect(cutScale(0.75, 226, [])).toBe(0.75)
  })
  test('a label stays in the box around it, else on the canvas', () => {
    expect(settleLabel(20, 40, 300, { from: 10, to: 90 })).toBe(20)
    expect(settleLabel(48, 40, 300, { from: 10, to: 84 })).toBe(40)
    expect(settleLabel(280, 60, 300)).toBe(240)
    // Words wider than their box are no longer its label.
    expect(settleLabel(20, 100, 300, { from: 10, to: 60 })).toBe(20)
  })
})

describe('tables', () => {
  const words = (want: number, least = 60) => ({ numeric: false, want, least }), number = (want: number) => ({ numeric: true, want, least: want })
  const total = (t: { widths: number[]; gaps: number[] }) => [...t.widths, ...t.gaps].reduce((a, b) => a + b, 0)
  test('what is left over parts the columns evenly, and figures end on the edge', () => {
    const t = fitTable([words(80), number(50), number(50)], 480)
    expect(t.gaps).toEqual([0, 150, 150])
    expect(total(t)).toBe(480)
  })
  test('words after a figure stand further from it than two columns of one kind', () => {
    const t = fitTable([number(100), words(100), words(100)], 380)
    expect(t.gaps[1]! - t.gaps[2]!).toBe(16)
  })
  test('sentences wrap before a name does, and a figure never does', () => {
    const t = fitTable([words(90), words(360), number(70)], 400)
    expect(t.widths[0]).toBe(90)
    expect(t.widths[2]).toBe(70)
    expect(total(t)).toBeLessThanOrEqual(400)
  })
  test('one that scrolls is cut through a column, never between two', () => {
    const even = Array.from({ length: 9 }, (_, i) => (i % 2 ? number(70) : words(110, 110)))
    const uneven = [words(102, 102), words(68, 68), words(68, 68), number(60), number(40), number(43), number(46)]
    for (let width = 240; width <= 760; width++) for (const columns of [even, uneven]) {
      const t = fitTable(columns, width)
      if (!t.scrolls) continue
      let x = 0
      const inside = t.widths.some((w, i) => { const from = x + t.gaps[i]!; x = from + w; return width > from + 12 && width < x - 12 })
      expect(inside).toBe(true)
    }
  })
})

test('segments close up before a menu takes their place', () => {
  const labels = ['Write', 'Split', 'Run', 'Check', 'Draw']
  expect(WIDTHS.slice(0, 3).map(width => fitSegments(labels, width - 42))).toEqual([null, 6, 10])
  expect(fitSegments(['Everything in this repository', 'Only the changed files'], 278)).toBeNull()
})

test('a row breaks into lines by what each part needs', () => {
  expect(fitLines([160, 160, 70], 400, 12)).toEqual([[0, 1], [2]])
  expect(fitLines([500], 300, 12)).toEqual([[0]])
})

test('groups stand at least twice as far apart as what is in them, whatever gap was asked', () => {
  for (const gap of [undefined, 4, 8]) {
    const near = Math.max(spaced('data', 'note', true, gap), spaced('text', 'data', true, gap)), apart = Math.min(spaced('section', 'data', true, gap), spaced('data', 'actions', true, gap), spaced('control', 'section', true, gap))
    expect(apart).toBeGreaterThanOrEqual(near * 2)
  }
  expect(spaced('data', 'data', true, 0)).toBe(0)
})

test('a part wants room for its icon, its mark and its longest word', () => {
  const [plain, icon, press] = assignIds([el('Card', { title: 'Datenschutzverordnung' }), el('Card', { title: 'Datenschutzverordnung', icon: 'shield' }), el('Card', { title: 'Datenschutzverordnung', icon: 'shield', onClick: { $handler: 'a' } })]).map(wantedWidth)
  expect(icon! - plain!).toBeCloseTo(40)
  expect(press! - icon!).toBeCloseTo(MARK_ROOM)
})
