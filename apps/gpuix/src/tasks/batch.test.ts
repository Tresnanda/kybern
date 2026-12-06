import { expect, test } from 'bun:test'
import { removeFromRun } from './batch.ts'

test('removing a task from the run drops it from the selection and keeps the rest', () => {
  const next = removeFromRun(['a', 'b', 'c'], new Set(['a', 'b', 'c', 'd']), 'b')
  expect(next.composer).toEqual(['a', 'c'])
  expect([...next.selected]).toEqual(['a', 'c', 'd'])
})

test('removing the last task closes the composer', () => {
  const next = removeFromRun(['a'], new Set(['a']), 'a')
  expect(next.composer).toBeNull()
  expect(next.selected.size).toBe(0)
})

test('removing a task that is not in the run changes nothing', () => {
  expect(removeFromRun(['a', 'b'], new Set(['a']), 'z').composer).toEqual(['a', 'b'])
})

