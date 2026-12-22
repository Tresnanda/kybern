import { describe, expect, test } from 'bun:test'
import { assignIds, el, share } from '../fixture.ts'
import type { UiNode } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { Hold } from './hold.ts'

const chart = (n: number) => el('Chart', { kind: 'line', data: [1, n] })
const parts = (nodes: readonly UiNode[]) => nodes.map(node => ({ key: node.id, nodes: [node] }))

/** A block painted at 0; every later version shares what did not change, as the runtime does. */
function block(...first: Parameters<typeof assignIds>[0]) {
  let nodes: readonly UiNode[] = assignIds(first), read = 0
  const hold = new Hold(() => { read++; return 100 })
  const draw = (at: number, next?: Parameters<typeof assignIds>[0], width = 680) => { if (next) nodes = share(nodes as UiNode[], assignIds(next)); hold.update(parts(nodes), [width], at) }
  draw(0)
  return { hold, draw, held: () => nodes.map(node => hold.height(node.id) !== undefined), key: (i: number) => nodes[i]!.id, reads: () => read }
}

describe('hold: the parts beside the one that moves', () => {
  test('one change holds nothing, the second holds the others, and a part that changes is let go', () => {
    const b = block(el('Table', { rows: [[1]] }), chart(1), chart(2))
    b.draw(1000, [el('Table', { rows: [[1]] }), chart(1), chart(3)])
    expect(b.held()).toEqual([false, false, false])
    b.draw(1050, [el('Table', { rows: [[1]] }), chart(1), chart(4)])
    expect(b.held()).toEqual([true, true, false])
    // Heights are read once, not on every step of a drag.
    expect(b.reads()).toBe(2)
    for (let i = 0; i < 10; i++) b.draw(1100 + i * 16, [el('Table', { rows: [[1]] }), chart(1), chart(10 + i)])
    expect(b.reads()).toBe(2)
    b.draw(1300, [el('Table', { rows: [[1]] }), chart(9), chart(20)])
    expect(b.held()).toEqual([true, false, false])
  })
  test('the pointer over a chart holds the others, never the chart', () => {
    const b = block(chart(1), chart(2))
    expect(b.hold.point(b.key(0), 1000)).toBe(false)
    expect(b.hold.point(b.key(0), 1016)).toBe(true)
    expect(b.held()).toEqual([false, true])
    // On to the other one: it draws itself again at once.
    expect(b.hold.point(b.key(1), 1400)).toBe(true)
    expect(b.held()).toEqual([true, false])
  })
  test('a scroll, a new width and a pause let go', () => {
    const b = block(chart(1), chart(2))
    const move = (at: number) => { b.hold.point(b.key(0), at); b.hold.point(b.key(0), at + 16) }
    move(1000)
    b.hold.scroll()
    expect(b.held()).toEqual([false, false])
    expect(b.hold.point(b.key(0), 1050)).toBe(false)
    move(4000)
    expect(b.held()).toEqual([false, true])
    b.draw(4050, undefined, 500)
    expect(b.held()).toEqual([false, false])
    expect(b.hold.left(4016 + 1500)).toBeLessThanOrEqual(0)
  })
  test('a part not yet painted as it is now, or one that opens, loads or takes a click, is never held', () => {
    const rest = [el('Details', { summary: 'More' }, chart(1)), el('Card', null, el('Button', null, 'Go')), el('Chart', { onSelect: { $handler: 'h' } } as never), el('Text', null, 'Words'), el('Table', { rows: Array.from({ length: 20 }, () => [1]) })]
    const b = block(...rest, chart(1), chart(2))
    b.draw(1000, [...rest, chart(5), chart(2)])
    b.draw(1050, [...rest, chart(5), chart(3)])
    expect(b.held()).toEqual([false, false, false, false, false, false, false])
    b.draw(1400, [...rest, chart(5), chart(4)])
    expect(b.held()).toEqual([false, false, false, false, false, true, false])
  })
})
