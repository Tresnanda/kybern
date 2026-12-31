import { expect, test } from 'bun:test'
import { previewTop } from './rail.tsx'

// Four prompts in a 900 px pane whose composer takes 260: the rail's rows are centred in the 604 px above it.
test('the message preview sits beside the bar it describes, however tall the composer is', () => {
  const height = 900, railHeight = height - 12 - (260 + 24)
  const middle = (row: number) => 12 + (railHeight - 4 * 14) / 2 + row * 14 + 7
  for (const row of [0, 3]) expect(previewTop({ height, railHeight, rows: 4, row }) + 40).toBe(middle(row))
  expect(previewTop({ height: 100, railHeight: 60, rows: 4, row: 3 })).toBe(12)
})
