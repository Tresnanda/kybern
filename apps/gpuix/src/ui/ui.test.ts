import { describe, expect, test } from 'bun:test'
import { markdownParts } from '../transcript/markdown.tsx'
import { splitUiFences } from './fence.ts'
import { assignIds, countElements, el, fixtureSession, revealPrefix, share } from './fixture.ts'
import { niceTicks, safePathData, safeTransform } from './render/geometry.ts'
import { drawingLayers } from './render/drawing.tsx'
import { takesMessages } from './host.ts'
import { holdTerminalOutput } from '../terminal/output.ts'
import type { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import type { Thread } from '../../../../packages/kybern-client/src/types.ts'
import type { UiNode } from '../../../../packages/kybern-client/src/ui/contract.ts'
import { UI_DRAW } from '../../../../packages/kybern-client/src/ui/draw.ts'
import { UI_EXAMPLES, catalogProgram } from './examples.ts'

describe('ui fences', () => {
  const reply = 'Here:\n\n```ui\n<Stat label="A" value={1} />\n```\n\nAnd a second:\n\n```ts\nconst x = "```ui"\n```\n\n```ui\n<Chart'
  test('split prose, blocks and an open block, skipping a ui marker inside another fence', () => {
    const parts = splitUiFences(reply)
    expect(parts.map(p => p.kind)).toEqual(['text', 'ui', 'text', 'ui'])
    expect(parts[1]).toEqual({ kind: 'ui', source: '<Stat label="A" value={1} />', complete: true, index: 0 })
    expect(parts[3]).toEqual({ kind: 'ui', source: '<Chart', complete: false, index: 1 })
  })
  test('an opening line still streaming is prose until it ends', () => {
    expect(splitUiFences('Look\n```ui').map(p => p.kind)).toEqual(['text'])
  })
  test('indices match the settled answer parts, so the live session carries over', () => {
    const settled = reply + '\n/>\n```\n'
    const live = splitUiFences(settled).filter(p => p.kind === 'ui').map(p => (p as { source: string }).source)
    const parts = markdownParts(settled).filter(p => p.kind === 'code' && p.language === 'ui').map(p => p.text)
    expect(parts).toEqual(live)
  })
})

describe('fixture sessions', () => {
  test('unchanged subtrees keep their identity across commits', () => {
    const a = assignIds([el('Stack', null, el('Text', null, 'one'), el('Text', null, 'two'))])
    const b = assignIds([el('Stack', null, el('Text', null, 'one'), el('Text', null, 'three'))])
    const shared = share(a, b)
    const stack = shared[0] as unknown as { children: readonly unknown[] }
    expect(shared[0]).not.toBe(a[0])
    expect(stack.children[0]).toBe((a[0] as { children: readonly unknown[] }).children[0])
  })
  test('a streaming prefix leaves the last node’s ancestors open', () => {
    const tree = assignIds([el('Card', null, el('Text', null, 'a'), el('Text', null, 'b')), el('Divider')])
    expect(countElements(tree)).toBe(6)
    const { nodes } = revealPrefix(tree, 3)
    expect(nodes).toHaveLength(1)
    expect(nodes[0]).toMatchObject({ type: 'Card', open: true })
    expect(revealPrefix(tree, 99).nodes[0]).not.toHaveProperty('open')
  })
  test('state survives an event and every example builds', () => {
    const session = fixtureSession(UI_EXAMPLES['runs-5k']!.program)
    session.dispatch('pick', [2])
    const chart = session.state().nodes[0] as unknown as { props: { selected: number } }
    expect(chart.props.selected).toBe(2)
    for (const example of Object.values(UI_EXAMPLES)) expect(fixtureSession(example.program).state().nodes.length).toBeGreaterThan(0)
    expect(fixtureSession(catalogProgram).state().nodes.length).toBeGreaterThan(10)
  })
})

describe('drawing and chart geometry', () => {
  test('ticks are round and cover the data', () => {
    expect(niceTicks(28.9, 32.6)).toEqual([28, 29, 30, 31, 32, 33])
    expect(niceTicks(0, 497, 4)).toEqual([0, 200, 400, 600])
  })
  test('agent path data and transforms are checked, never passed through raw', () => {
    expect(safePathData('M 0 0 L 10 10 Z')).toBe('M 0 0 L 10 10 Z')
    expect(safePathData('M0 0" onload="x')).toBeNull()
    expect(safeTransform('translate(10 20) rotate(45)')).toBe('translate(10 20) rotate(45)')
    expect(safeTransform('url(#x)')).toBeNull()
  })
  test('shapes sort into one layer per colour; labels come out as text', () => {
    const tree = assignIds([el('Circle', { cx: 5, cy: 5, r: 3, fill: 'warning' }), el('Line', { x1: 0, y1: 0, x2: 9, y2: 9, tone: 'accent' }), el('Group', { transform: 'translate(10 0)' }, el('Label', { x: 1, y: 2 }, 'N'))])
    const { layers, labels } = drawingLayers(tree, 1)
    expect([...layers.keys()].sort()).toEqual(['accent', 'warning'])
    expect(labels[0]).toMatchObject({ x: 11, y: 2, text: 'N' })
  })
  test('nothing is drawn far outside the box, whatever says so', () => {
    const far = 1e9
    const numbers = (nodes: readonly UiNode[]) => [...drawingLayers(nodes, 1, 100).layers.values()].join('').replaceAll('#000', '').match(/-?\d+(\.\d+)?/g)!.map(Number)
    const drawn = [
      el('Line', { x1: 0, y1: 0, x2: far, y2: 0, dash: true }), el('Circle', { cx: far, cy: 0, r: far }), el('Path', { d: `M0 0L${far} -1e12h${far}` }),
      el('Polyline', { points: [[0, 0], [far, -far]] }), el('Polyline', { points: `0,0 ${far},${far}` }), el('Rect', { x: -far, y: 0, width: far, height: 4 }),
    ]
    for (const node of drawn) expect(Math.max(...numbers(assignIds([node])).map(Math.abs))).toBeLessThanOrEqual(100 * UI_DRAW.drawingReach)
    // A group cannot carry a shape there either.
    const scaled = [...drawingLayers(assignIds([el('Group', { transform: 'scale(1000)' }, el('Line', { x1: 0, y1: 5, x2: far, y2: 5 }))]), 1, 100).layers.values()].join('')
    expect(scaled).toContain('x2="0.8"')
    expect(drawingLayers(assignIds([el('Group', { transform: `translate(${far} 0)` }, el('Circle', { r: 4 }))]), 1, 100).layers.size).toBe(0)
  })
  test('a dashed outline too long to have dashes anyone sees is solid', () => {
    const dashed = (points: number[][]) => [...drawingLayers(assignIds([el('Polyline', { points, dash: true })]), 1, 100).layers.values()].join('').includes('dasharray')
    expect(dashed(Array.from({ length: 200 }, (_, i) => [i / 2, 50 + 20 * Math.sin(i / 9)]))).toBe(true)
    expect(dashed(Array.from({ length: 5000 }, (_, i) => [i % 2 ? 1e9 : -1e9, 0]))).toBe(false)
  })
})

test('only a thread with a composer takes replies', () => {
  const thread = { status: 'idle' } as Thread
  expect(takesMessages(thread)).toBe(true)
  expect(takesMessages({ ...thread, status: 'archived' })).toBe(false)
  expect(takesMessages({ ...thread, subagent: {} } as Thread)).toBe(false)
  expect(takesMessages(undefined)).toBe(false)
})

test('a terminal shared by its tab and a row is unsubscribed by the last to go', () => {
  const calls: string[] = []
  const client = { call: async (method: string) => { calls.push(method) } } as unknown as KybernClient
  const tab = holdTerminalOutput(client, 't'), row = holdTerminalOutput(client, 't')
  expect([tab.alone, row.alone]).toEqual([true, false])
  tab.release(); tab.release()
  expect(calls).toEqual([])
  row.release()
  expect(calls).toEqual(['terminals.unsubscribe'])
})
