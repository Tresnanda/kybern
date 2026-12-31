import { expect, test } from 'bun:test'
import { rowTree, STEP } from './rowTree.ts'
import { ARROW_X, MARK_X } from './rowStyle.ts'

const row = (depth: number, patch = {}) => rowTree({ depth, last: true, rails: 0, open: false, toggle: false, anchor: 15, ...patch })
/** The arrow of a row, 6px wide in its 12px box, in the same coordinates. */
const arrow = (depth: number) => ({ from: 8 + ARROW_X + depth * STEP - 3, to: 8 + ARROW_X + depth * STEP + 3 })
/** Its 12px mark, in a 16px box. */
const mark = (depth: number) => 8 + MARK_X + depth * STEP + 2

test('a thread hangs its agents from its arrow, not its logo', () => {
  const { below } = row(0, { open: true, toggle: true })
  expect(below!.x).toBe((arrow(0).from + arrow(0).to) / 2)
  expect(below!.from).toBeGreaterThan(15 + 6)
})

test('the arrow has its place between the row’s edge and the logo', () => {
  expect(arrow(0).from).toBeGreaterThan(8)
  expect(arrow(0).to).toBeLessThan(mark(0))
})

test('an agent’s line meets the stem of the row above and stops short of its logo', () => {
  const { branch } = row(1)
  expect(branch!.x).toBe(row(0, { open: true }).below!.x)
  expect(branch!.tickEnd).toBeLessThan(mark(1))
  expect(mark(1) - branch!.tickEnd).toBeLessThanOrEqual(5)
})

test('with agents of its own, the line stops short of its arrow instead, which starts the next stem', () => {
  const { branch, below } = row(1, { toggle: true, open: true })
  expect(branch!.tickEnd).toBeGreaterThan(branch!.x)
  expect(branch!.tickEnd).toBeLessThan(arrow(1).from)
  expect(below!.x).toBe(row(2).branch!.x)
})

test('an outer stem runs on past a deeper row in its own column', () => {
  expect(row(2, { rails: 1 }).rails).toEqual([row(1).branch!.x])
})
