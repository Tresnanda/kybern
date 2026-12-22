import { expect, test } from 'bun:test'
import { assignIds, el } from '../fixture.ts'
import { drawingLayers } from './drawing.tsx'

test('a sub-float coordinate change reuses both masks of an outlined circle', () => {
  const masks = (cx: number) => [...drawingLayers(assignIds([el('Circle', { cx, cy: 50, r: 40 })]), 1).layers.values()]
  const sources = new Set([80, 80 + 1e-9, 80 - 1e-9].flatMap(masks))
  expect(sources.size).toBe(2)
  expect(masks(81).every(source => !sources.has(source))).toBe(true)
})

test('a hairline snaps before losing precision at a pixel boundary', () => {
  const [line] = drawingLayers(assignIds([el('Line', { x1: 80 - 1e-9, x2: 80 - 1e-9, y2: 40 })]), 1).layers.values()
  expect(line).toContain('x1="79.5"')
})
