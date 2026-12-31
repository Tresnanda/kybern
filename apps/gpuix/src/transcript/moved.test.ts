import { describe, expect, test } from 'bun:test'
import { createTurnGrouper, type Block } from '../../../../packages/kybern-client/src/transcript.ts'
import type { HistoryItem } from '../../../../packages/kybern-client/src/types.ts'
import { handoffFrom, isCarriedTurn, moveLineOf, olderElsewhere, withCarriedTurns } from './moved.ts'

const at = (minute: number) => new Date(Date.UTC(2026, 11, 31, 10, minute)).toISOString()
const message = (text: string) => ({ parts: [{ type: 'text' as const, text }] })
const handoff = (from: string, title = 'Fix the "total" line') => `# Hand-off: ${title}\n\nThis work started on ${from} (thread "${title}"). Pick it up from here.\n\n## Goal\nx\n\n---\nContinued from "${title}" on ${from}: kybern://machine/m/thread/t\nThis checkout is on \`kybern/move-1\`, a snapshot of that thread's work including its uncommitted changes. The earlier conversation is above, under "Earlier on ${from}"; the original thread is now read-only and this one carries on from it.`
const items: HistoryItem[] = [
  { role: 'user', text: 'Fix the total', at: at(0) },
  { role: 'assistant', text: 'Looking.', at: at(1) },
  { role: 'tool', tool: 'Bash', text: 'Bash: pnpm test', at: at(2) },
  { role: 'assistant', text: 'Fixed.', at: at(4) },
  { role: 'user', text: 'Thanks', at: at(9) },
]
const history = (list = items, omitted = 0): Block => ({ kind: 'history', id: 'history:2', turnId: 'nil', at: at(10), seq: 2, fromMachine: 'mac', fromMachineName: 'MacBook Pro', fromThread: 'old', fromTitle: 'x', items: list, omitted })
const user = (id: string, turnId: string, text: string): Block => ({ kind: 'user', id, turnId, at: at(11), seq: 3, message: message(text) })

describe('a thread that moved here', () => {
  test('reads as turns: the last answer stands, the rest is the work before it', () => {
    const turns = withCarriedTurns(createTurnGrouper()([history(), user('u', 't1', handoff('MacBook Pro'))]), true)
    expect(turns).toHaveLength(3)
    const [first, second, here] = turns
    expect(first!.answer?.text).toBe('Fixed.')
    expect(first!.work.map((block) => block.kind)).toEqual(['assistant', 'tool'])
    expect(first!.work[1]).toMatchObject({ call: { name: 'Bash', input: { command: 'pnpm test' } }, complete: true })
    expect(first!.end?.durationMs).toBe(4 * 60_000)
    expect(second!.user?.message.parts).toEqual([{ type: 'text', text: 'Thanks' }])
    expect(second!.answer).toBeNull()
    expect([first, second, here].map((turn) => isCarriedTurn(turn!.turnId))).toEqual([true, true, false])
    expect(moveLineOf(here!)).toEqual({ from: 'MacBook Pro', to: null })
    expect(turns.some((turn) => turn.work.some((block) => block.kind === 'history'))).toBe(false)
  })

  test('keeps its turns while new output streams, so rows and scroll anchors stay', () => {
    const group = createTurnGrouper(), old = history(), sent = user('u', 't1', handoff('MacBook Pro'))
    const before = withCarriedTurns(group([old, sent]), true)
    const after = withCarriedTurns(group([old, sent, { kind: 'assistant', id: 'a', turnId: 't1', at: at(12), seq: 4, origin: { kind: 'root' }, messageId: 'a', segment: 0, text: 'On it', thinking: '', complete: false }]), true)
    expect(after[0]).toBe(before[0]!)
    expect(after[1]).toBe(before[1]!)
    expect(moveLineOf(after[2]!)?.from).toBe('MacBook Pro')
  })

  test('a second move shows both lines, each with where it went', () => {
    const twice = [...items, { role: 'user', text: handoff('fedora'), at: at(9) } satisfies HistoryItem, { role: 'assistant', text: 'Here.', at: at(9) } satisfies HistoryItem]
    const turns = withCarriedTurns(createTurnGrouper()([history(twice), user('u', 't1', handoff('MacBook Pro'))]), true)
    expect(turns.map(moveLineOf).filter(Boolean)).toEqual([{ from: 'fedora', to: 'MacBook Pro' }, { from: 'MacBook Pro', to: null }])
  })

  test('messages left behind are offered on the first turn only', () => {
    const turns = withCarriedTurns(createTurnGrouper()([history(items, 12)]), true)
    expect(turns.map((turn) => !!olderElsewhere(turn))).toEqual([true, false])
  })

  test('an ordinary thread is untouched', () => {
    const turns = createTurnGrouper()([user('u', 't1', 'hello')])
    expect(withCarriedTurns(turns, false)).toBe(turns)
  })
})

test('only the daemon’s hand-off counts as one', () => {
  expect(handoffFrom(message(handoff('MacBook Pro')))).toBe('MacBook Pro')
  // Clipped when it moved again.
  expect(handoffFrom(message(handoff('fedora').slice(0, 120)))).toBe('fedora')
  // An edited note keeps its ending.
  expect(handoffFrom(message(`Run the tests.${handoff('fedora').slice(handoff('fedora').indexOf('\n\n---'))}`))).toBe('fedora')
  expect(handoffFrom(message('Continued from "x" on fedora: see the notes'))).toBeNull()
})
