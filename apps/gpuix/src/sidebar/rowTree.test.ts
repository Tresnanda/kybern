import { expect, test } from 'bun:test'
import { rowTree, STEP } from './rowTree.ts'

const row = (depth: number, patch = {}) => rowTree({ depth, last: true, rails: 0, open: false, toggle: false, anchor: 15, ...patch })
/** The 12px arrow of a row, in the same coordinates (`ChildToggle`, 24px wide at 4 + depth * STEP inside the inset). */
const arrow = (depth: number) => ({ from: 8 + 4 + depth * STEP + 6, to: 8 + 4 + depth * STEP + 18 })
/** Its 12px mark, in a 16px box. */
const mark = (depth: number) => 8 + 28 + depth * STEP + 2

test('a thread hangs its agents from its arrow, not its logo', () => {
  const { below } = row(0, { open: true, toggle: true })
  expect(below!.x).toBe((arrow(0).from + arrow(0).to) / 2)
  expect(below!.from).toBeGreaterThan(15 + 6)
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
