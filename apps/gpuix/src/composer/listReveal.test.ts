import { describe, expect, test } from 'bun:test'
import { revealItem } from './listReveal.ts'

// The top padding, a header, then rows of 28.
const height = (item: number) => (item === 0 ? 4 : item === 1 ? 35 : 28)
const reveal = (item: number, first: number, last: number, listHeight = 100) => revealItem({ item, visible: { first, last }, height, isHeader: (at) => at === 1, listHeight })

describe('revealItem', () => {
  test('leaves a row that is in view alone', () => expect(reveal(3, 1, 6)).toBeNull())

  test('puts a row above at the top, with the header over a section’s first row', () => {
    expect(reveal(4, 6, 9)).toEqual({ index: 4 })
    expect(reveal(2, 5, 9)).toEqual({ index: 1 })
  })

  test('puts a row below on the bottom edge', () => {
    // 4 + 35 + 28 × 4 = 151 to the bottom of item 5, so 51 px are above the list: past the padding and the header, 12 into item 2.
    expect(reveal(5, 0, 4)).toEqual({ index: 2, offset: 12 })
  })

  test('leaves the room asked for under it', () => {
    expect(revealItem({ item: 5, visible: { first: 0, last: 4 }, height, isHeader: () => false, listHeight: 100, below: 10 })).toEqual({ index: 2, offset: 22 })
  })

  test('does not scroll a list that fits', () => expect(reveal(3, 0, 0, 400)).toEqual({ index: 0, offset: 0 }))
})
