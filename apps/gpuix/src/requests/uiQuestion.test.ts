import { expect, test } from 'bun:test'
import type { QuestionDrawing } from '../../../../packages/kybern-client/src/ui/question.ts'
import { answersInBlock, nextDrawing } from './uiQuestion.ts'

test('the plain card, once open, stays: the reader may be answering in it', () => {
  const after = (...steps: QuestionDrawing[]) => steps.reduce<QuestionDrawing | undefined>(nextDrawing, undefined)
  expect(after('starting', 'block')).toBe('block')
  expect(after('starting', 'card', 'starting')).toBe('card') // too slow to start…
  expect(after('starting', 'card', 'block')).toBe('both') // …and drawn after all
  expect(after('both', 'block')).toBe('both')
  expect(after('block', 'card')).toBe('card') // it failed while the reader used it
  expect(after('block', 'starting')).toBe('block')
})

test('the composer is free only while the block holds the question', () => {
  expect((['starting', 'block', 'both', 'card'] as const).map(answersInBlock)).toEqual([true, true, false, false])
  expect(answersInBlock(null)).toBe(false)
})
