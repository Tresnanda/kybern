import { expect, test } from 'bun:test'
import { ICON_PAD, tokenText } from './token-text.ts'

test('a chip with an icon leads with the pad, one without does not', () => {
  const doc = tokenText('@a.ts and @b', [{ token: '@a.ts', label: 'a.ts', icon: '<svg/>' }, { token: '@b', label: 'b' }])
  expect(doc.text).toBe(`${ICON_PAD}a.ts and b`)
  expect(doc.spans.map(span => [span.start, span.end])).toEqual([[0, ICON_PAD.length + 4], [ICON_PAD.length + 9, ICON_PAD.length + 10]])
})

