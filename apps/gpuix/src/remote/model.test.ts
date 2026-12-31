import { describe, expect, test } from 'bun:test'
import { controlAction, firstPhone, phoneGroups, pictureRect, takesInput, wantedSize, type Phone, type RemoteScreen } from './model.ts'

const agent = { provider: 'claude-code', name: 'Claude Code' }
const screen = (patch: Partial<RemoteScreen>): RemoteScreen => ({ phase: 'live', size: { width: 1280, height: 800 }, mine: false, ...patch })
const phone = (id: string, place: Phone['place'], patch: Partial<Phone> = {}): Phone => ({ id, name: id, system: 'ios', version: 'iOS 27.1', place, on: false, size: { width: 402, height: 874 }, ...patch })
const mac = { id: 'mac', name: 'MacBook Pro', mac: true }, box = { id: 'box', name: 'acme-web-5', sandbox: true }

describe('control', () => {
  test('is only shown while an agent uses a live screen', () => {
    expect(controlAction(screen({}))).toBeNull()
    expect(controlAction(screen({ mine: true }))).toBeNull()
    expect(controlAction(screen({ agent }))).toBe('take')
    expect(controlAction(screen({ agent, mine: true }))).toBe('hand-back')
    expect(controlAction(screen({ agent, mine: true, phase: 'reconnecting' }))).toBeNull()
  })
  test('input waits for control only when an agent has it', () => {
    expect(takesInput(screen({}))).toBe(true)
    expect(takesInput(screen({ agent }))).toBe(false)
    expect(takesInput(screen({ agent, mine: true }))).toBe(true)
  })
})

describe('size', () => {
  const room = { width: 1121, height: 845 }
  test('follows the tab, in even pixels', () => expect(wantedSize(room, screen({}))).toEqual({ width: 1122, height: 846 }))
  test('stays while an agent uses the screen', () => expect(wantedSize(room, screen({ agent }))).toEqual({ width: 1280, height: 800 }))
  test('a narrow tab gets a screen apps can work with', () => expect(wantedSize({ width: 400, height: 845 }, screen({}))).toEqual({ width: 800, height: 1690 }))
  test('the picture is centred and whole', () => expect(pictureRect({ width: 640, height: 845 }, { width: 1280, height: 800 })).toEqual({ x: 0, y: 223, width: 640, height: 400 }))
  test('rounding leaves no hairline at an edge', () => expect(pictureRect(room, wantedSize(room, screen({})))).toEqual({ x: 0, y: 0, ...room }))
})

describe('phones', () => {
  test('one that is on where the thread runs opens first, then one on a Mac', () => {
    const phones = [phone('a', mac, { on: true }), phone('b', box, { on: true }), phone('c', mac)]
    expect(firstPhone(phones, 'box')?.id).toBe('b')
    expect(firstPhone(phones, 'elsewhere')?.id).toBe('a')
    expect(firstPhone([phone('c', mac), phone('d', box)], 'box')?.id).toBe('d')
    expect(firstPhone([])).toBeUndefined()
  })
  test('the groups lead with the thread’s place, and phones of one name say their version', () => {
    const groups = phoneGroups([phone('x', mac, { name: 'iPhone 17' }), phone('y', mac, { name: 'iPhone 17', version: 'iOS 26.4', on: true }), phone('z', box)], 'box')
    expect(groups.map((group) => group.id)).toEqual(['sandboxes', 'mac'])
    expect(groups[0]!.phones.map((one) => one.name)).toEqual(['acme-web-5'])
    expect(groups[1]!.phones.map((one) => [one.name, one.detail])).toEqual([['iPhone 17, iOS 26.4', 'On'], ['iPhone 17, iOS 27.1', undefined]])
  })
})
