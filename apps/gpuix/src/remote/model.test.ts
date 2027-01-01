import { describe, expect, test } from 'bun:test'
import { controlAction, firstPhone, floatSize, phoneGroups, phoneView, pictureRect, takesInput, waitingHosts, wantedSize, type Phone, type PhoneHost, type RemoteScreen } from './model.ts'

const agent = { provider: 'claude-code', name: 'Claude Code' }
const screen = (patch: Partial<RemoteScreen>): RemoteScreen => ({ phase: 'live', size: { width: 1280, height: 800 }, mine: false, ...patch })
const phone = (id: string, place: Phone['place'], patch: Partial<Phone> = {}): Phone => ({ id, name: id, system: 'ios', version: 'iOS 27.1', place, on: false, size: { width: 402, height: 874 }, ...patch })
const mac = { id: 'mac', name: 'MacBook Pro', mac: true }, box = { id: 'box', name: 'acme-web-5', sandbox: true }
const cloud = { id: 'cloud', name: 'iphone-1', sandbox: true, asleep: true, price: '$1.20 an hour' }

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
  test('stays while an agent uses the screen, whoever has control', () => {
    for (const mine of [false, true]) expect(wantedSize(room, screen({ agent, mine }))).toEqual({ width: 1280, height: 800 })
    expect(wantedSize(room, screen({ resizable: false }))).toEqual({ width: 1280, height: 800 })
  })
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
  test('the ones that are on lead, then each machine, the thread’s first and the sandboxes last', () => {
    const hosts: PhoneHost[] = [{ id: 'studio', name: 'Mac Studio', mac: true, state: 'ready' }, { id: 'mac', name: 'MacBook Pro', mac: true, state: 'ready' }]
    const studio = { id: 'studio', name: 'Mac Studio', mac: true }
    const groups = phoneGroups([phone('s', studio), phone('new', mac, { fresh: true }), phone('x', mac, { name: 'iPhone 17' }), phone('y', mac, { name: 'iPhone 17', version: 'iOS 26.4', on: true }), phone('z', box, { system: 'android' }), phone('m', cloud), phone('n', cloud)], hosts, 'mac')
    expect(groups.map((group) => group.label)).toEqual(['Running', 'MacBook Pro', 'Mac Studio', 'iphone-1', 'Android sandboxes'])
    expect(groups[0]!.phones.map((one) => [one.name, one.detail])).toEqual([['iPhone 17, iOS 26.4', 'MacBook Pro']])
    expect(groups[1]!.phones.map((one) => one.name)).toEqual(['iPhone 17, iOS 27.1', 'new'])
    expect(groups[3]!.phones.map((one) => [one.name, one.detail])).toEqual([['m', undefined], ['n', undefined]])
    expect(groups[4]!.phones.map((one) => one.name)).toEqual(['acme-web-5'])
  })
  test('a single machine is never named', () => {
    const groups = phoneGroups([phone('a', mac, { on: true }), phone('b', mac)], [{ ...mac, state: 'ready' }])
    expect(groups.map((group) => [group.label, group.phones[0]!.detail])).toEqual([['Running', undefined], [undefined, undefined]])
  })
})

describe('what the phone panel shows', () => {
  const ready: PhoneHost = { ...mac, state: 'ready' }
  const show = (hosts: PhoneHost[], phones: Phone[] = []) => phoneView({ phones, hosts }).show
  test('a slow or absent machine never hides the phones of the others', () => {
    const hosts: PhoneHost[] = [ready, { id: 's', name: 'S', state: 'looking' }, { id: 'o', name: 'O', state: 'offline' }]
    expect(show(hosts, [phone('a', mac)])).toBe('phone')
    expect(waitingHosts(hosts).map((host) => host.id)).toEqual(['s', 'o'])
  })
  test('a new iPhone is picked by its sandbox, until its Mac names its phones', () => {
    const picked = 'pc/box:1', other = phone('pc/box:12', cloud, { on: true })
    const view = (phones: Phone[]) => phoneView({ phones: [other, ...phones], hosts: [], picked })
    expect(view([phone(picked, cloud)])).toMatchObject({ phone: { id: picked } })
    expect(view([phone(`${picked}:sim:a`, cloud), phone(`${picked}:sim:b`, cloud, { starts: true })])).toMatchObject({ phone: { id: `${picked}:sim:b` } })
  })
  test('without a phone it says the nearest reason', () => {
    expect(show([])).toBe('none')
    expect(show([{ ...mac, state: 'looking' }])).toBe('looking')
    expect(show([{ ...mac, state: 'installing' }])).toBe('installing')
    expect(show([{ ...ready, needs: ['android', 'ios'] }])).toBe('need')
    expect(show([{ ...mac, state: 'offline' }])).toBe('offline')
    // A computer that can't run iPhones is sent to a sandbox, which needs nothing installed.
    expect(show([{ id: 'pc', name: 'PC', state: 'ready', needs: ['android'] }])).toBe('none')
  })
  test('a picked phone waits for its machine instead of another taking its place', () => {
    const phones = [phone('pc/a', { id: 'pc', name: 'PC' }, { on: true })], looking = { id: 'mac', name: 'Mac', state: 'looking' as const }, picked = 'mac/b'
    expect(phoneView({ phones, hosts: [looking], picked })).toEqual({ show: 'looking' })
    expect(phoneView({ phones, hosts: [{ ...looking, state: 'ready' }], picked })).toMatchObject({ show: 'phone', phone: { id: 'pc/a' } })
  })
  test('a setup that was asked for goes away once it is done', () => {
    const asked = { phones: [phone('a', mac)], need: { host: 'mac', need: 'android' as const } }
    expect(phoneView({ ...asked, hosts: [{ ...ready, needs: ['android'] }] }).show).toBe('need')
    expect(phoneView({ ...asked, hosts: [ready] }).show).toBe('phone')
  })
})

test('a floating phone keeps its shape in a small window', () => {
  const size = floatSize({ width: 400, height: 800 }, 900, { width: 700, height: 800 })
  expect(size).toEqual({ width: 240, height: 480 })
})
