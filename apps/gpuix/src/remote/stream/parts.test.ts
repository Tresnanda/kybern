import { expect, test } from 'bun:test'
import pageText from './page.html' with { type: 'text' }
import { joinParts, type Part } from './parts.ts'

const source = /function piecesOf\(data\) \{\n[\s\S]*?\n\}/.exec((pageText as unknown as string).replaceAll('\r\n', '\n'))![0]
const piecesOf = new Function(`${source}; return piecesOf`)() as (data: unknown) => (Part & { kind: string })[]
/** What `webview.m`, `webview-linux.c` and the Windows host let through, with room for the names they add. */
const MOST = 65536 - 400

test.each([
  ['a picture', { kind: 'still', image: `data:image/jpeg;base64,${'Ab/+'.repeat(90_000)}` }],
  ['a long text', { kind: 'told', data: { type: 'clipboard', text: 'Grüße, 世界 🎉 "quoted" \\ back\n'.repeat(9_000) } }],
  ['quotes only', { kind: 'told', data: { type: 'clipboard', text: '"\\'.repeat(60_000) } }],
])('%s reaches the app whole, in messages that the web view lets through', (_name, message) => {
  const pieces = piecesOf(message), join = joinParts()
  expect(pieces.length).toBeGreaterThan(1)
  for (const piece of pieces) expect(Buffer.byteLength(JSON.stringify(piece).replaceAll('/', '\\/'))).toBeLessThan(MOST)
  expect(pieces.map(join).filter(Boolean)).toEqual([message])
})

test('a short message goes as it is, and one that lost a piece is none', () => {
  const short = { kind: 'told', data: { type: 'clipboard', text: 'short' } }
  expect(piecesOf(short)).toEqual([short as never])
  const pieces = piecesOf({ kind: 'still', image: '"'.repeat(80_000) }), join = joinParts()
  expect(pieces.filter((_, i) => i !== 1).map(join).filter(Boolean)).toEqual([])
  expect(pieces.map(join).filter(Boolean)).toHaveLength(1)
})
