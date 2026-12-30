import { describe, expect, test } from 'bun:test'
import { agentCardKey, leaveAgentCard, registerAgentCard } from './ui.ts'

/** An agent's card above the composer of `main`, and the keys it got. */
function card(id = 'ask') {
  const keys: string[] = []
  let focused = 0
  const stop = registerAgentCard('main', { id, key: (key) => { keys.push(key); return key !== '9' }, focus: () => { focused++ } })
  return { keys, stop, focused: () => focused }
}

describe('keys of the empty composer for an agent’s card', () => {
  test('a digit chooses, then Return goes on', () => {
    const { keys, stop } = card()
    expect(agentCardKey('main', '2')).toBe(true)
    expect(agentCardKey('main', 'enter')).toBe(true)
    expect(keys).toEqual(['2', 'enter'])
    stop()
  })

  test('a stray Return, Esc or letter is never the card’s', () => {
    const { keys, stop } = card()
    for (const key of ['enter', 'escape', 'a', 'space']) expect(agentCardKey('main', key)).toBe(false)
    // A digit no row has is typed.
    expect(agentCardKey('main', '9')).toBe(false)
    expect(agentCardKey('main', 'enter')).toBe(false)
    expect(keys).toEqual(['9'])
    stop()
  })

  test('after typing, Return is the message’s again', () => {
    const { stop } = card()
    agentCardKey('main', '1')
    leaveAgentCard()
    expect(agentCardKey('main', 'enter')).toBe(false)
    stop()
  })

  test('a choice on one card never confirms the next one', () => {
    const first = card('one')
    agentCardKey('main', '1')
    const second = card('two')
    first.stop()
    expect(agentCardKey('main', 'enter')).toBe(false)
    expect(second.keys).toEqual([])
    second.stop()
    expect(agentCardKey('main', '1')).toBe(false)
  })

  test('arrows hand the keyboard over, and another thread’s composer reaches nothing', () => {
    const { keys, focused, stop } = card()
    expect(agentCardKey('other', 'down')).toBe(false)
    expect(agentCardKey('main', 'down')).toBe(true)
    expect([keys, focused()]).toEqual([['down'], 1])
    stop()
  })
})
