import { describe, expect, test } from 'bun:test'
import type { MachineChoice } from '../../../../packages/kybern-client/src/machineTarget.ts'
import type { Project, SandboxSizeInfo } from '../../../../packages/kybern-client/src/types.ts'
import type { ExistingSandbox, SandboxOffer } from '../sandboxes/model.ts'
import { chosenPlace, onlyRow, paneItems, panelHeight, railGroups, rowsOf, runOnLabel, runOnPlaces, stepRow, stepSystem, type RunOnInput } from './runOn.ts'

const web = { name: 'acme-web', path: '/home/sam/code/acme-web', is_git: true } as Project
const choice = (machineId: string, more: Partial<MachineChoice> = {}): MachineChoice => ({ machineId, name: machineId, isLocal: false, state: 'online', selectable: true, detail: 'Online', project: web, ...more })
const here = choice('mac', { isLocal: true })
const studio = choice('Studio PC')
const size = (id: string, cpus: number, gb: number, price: number): SandboxSizeInfo => ({ id, cpus, memory_mb: gb * 1024, price_micros_per_hour: price })
const boat: SandboxOffer = { service: 'boat', name: 'Boat', sizes: [size('s', 2, 4, 18_000), { ...size('m', 4, 8, 36_000), default: true }] }
/** Two sizes with the same CPUs, which no service has now. */
const twice: SandboxOffer = { ...boat, sizes: [...boat.sizes, size('m+', 4, 16, 54_000)] }
const box = (boxId: string, more: Partial<ExistingSandbox> = {}): ExistingSandbox => ({ boxId, service: 'boat', name: `acme-web-${boxId}`, title: `Thread ${boxId}`, state: 'Asleep', ...more })
const off: RunOnInput['sandbox'] = { offered: false, offers: [], existing: [], last: { sizes: {} }, wanted: false, target: null }
const on = { ...off, offered: true, offers: [boat] }
const input = (more: Partial<RunOnInput> = {}): RunOnInput => ({ choices: [], project: web, sandbox: off, ...more })
const names = (value: RunOnInput) => runOnPlaces(value).map((place) => place.label)
const place = (value: RunOnInput, label: string) => runOnPlaces(value).find((item) => item.label === label)!

describe('places', () => {
  test('the machines are one place, then the connected services', () => {
    expect(names(input({ choices: [here, studio], chosen: here, sandbox: on }))).toEqual(['Your machines', 'Boat'])
    expect(names(input({ sandbox: on }))).toEqual(['This computer', 'Boat'])
    expect(names(input({ choices: [here], chosen: here, sandbox: on }))).toEqual(['This computer', 'Boat'])
    expect(names(input({ choices: [here, studio], chosen: here }))).toEqual(['Your machines'])
    expect(railGroups(runOnPlaces(input({ choices: [here, studio], chosen: here, sandbox: on }))).map((group) => group.places.length)).toEqual([1, 1])
  })

  test('before a service is connected there is no rail: the setup is one more row under the computers', () => {
    const places = runOnPlaces(input({ choices: [here, studio], chosen: here, sandbox: { ...on, offers: [] } }))
    expect(places).toHaveLength(1)
    expect(paneItems(places[0]!).map((item) => item.id)).toEqual(['machine-mac', 'machine-Studio PC', 'line-setup', 'sandbox-setup'])
    expect(rowsOf(places[0]!).at(-1)!.action).toEqual({ do: 'setup' })
    expect(rowsOf(runOnPlaces(input({ sandbox: { ...on, offers: [] } }))[0]!).map((row) => [row.title, row.checked])).toEqual([['This computer', true], ['Set up sandboxes…', false]])
  })
})

describe('your machines', () => {
  const rows = (value: RunOnInput) => rowsOf(runOnPlaces(value)[0]!)

  test('are the machines alone, in a project and in a free chat', () => {
    for (const project of [web, undefined]) {
      expect(rows(input({ project, choices: [here, studio], chosen: studio })).map((row) => [row.title, row.checked, row.action])).toEqual([
        ['This computer', false, { do: 'machine', machineId: 'mac' }], ['Studio PC', true, { do: 'machine', machineId: 'Studio PC' }],
      ])
    }
  })

  test('nothing is checked while the chat goes to a sandbox, and the only computer brings it back in one click', () => {
    const wanted = { ...on, wanted: true, target: { service: 'boat', size: 's' } }
    const value = input({ choices: [here, studio], chosen: here, sandbox: wanted })
    expect(rows(value).some((row) => row.checked)).toBe(false)
    expect(chosenPlace(runOnPlaces(value))?.label).toBe('Boat')
    expect(onlyRow(place(input({ sandbox: wanted }), 'This computer'))).toMatchObject({ checked: false, action: { do: 'machine' } })
  })

  test('one that is offline can still be chosen; one without the project opens its setup', () => {
    const away = choice('Laptop', { state: 'offline', detail: 'Offline · sends when it returns' })
    const missing = choice('Server', { selectable: false, state: 'no-checkout', detail: 'Add to this machine…' })
    expect(rows(input({ choices: [here, away, missing], chosen: away }))).toMatchObject([
      { title: 'This computer', checked: false }, { title: 'Laptop', detail: away.detail, checked: true, action: { do: 'machine' } },
      { title: 'Server', detail: missing.detail, checked: false, action: { do: 'add', machineId: 'Server' } },
    ])
  })
})

describe('a service', () => {
  test('has one row per size, and the service’s usual one is ready the first time, the last used one after that', () => {
    const boatPlace = place(input({ sandbox: on }), 'Boat')
    expect(rowsOf(boatPlace).map((row) => [row.title, row.size?.price])).toEqual([['2 CPUs, 4 GB', '$0.018 an hour'], ['4 CPUs, 8 GB', '$0.036 an hour']])
    expect(boatPlace.preferred).toBe('sandbox-new-boat-m')
    expect(place(input({ sandbox: { ...on, last: { sizes: { boat: 's' } } } }), 'Boat').preferred).toBe('sandbox-new-boat-s')
  })

  test('lists the project’s sandboxes only when there are some, by name, with what they do and their size when it is known', () => {
    expect(place(input({ sandbox: on }), 'Boat').sections.map((section) => section.label)).toEqual(['New sandbox'])
    const value = input({ sandbox: { ...on, existing: [box('1', { state: '2 agents working', size: 'm' }), { boxId: '2', service: 'boat', name: 'Thread two', state: 'Asleep', size: 'old' }, box('far', { service: 'instabox' })] } })
    expect(place(value, 'Boat').sections[1]).toMatchObject({ label: 'Already in acme-web', rows: [{ title: 'acme-web-1', detail: '2 agents working · Thread 1', hint: '4 CPUs, 8 GB' }, { title: 'Thread two', detail: 'Asleep' }] })
  })

  test('whose sizes aren’t known still starts a sandbox', () => {
    const value = input({ sandbox: { ...on, offers: [{ ...boat, sizes: [] }], wanted: true, target: { service: 'boat' } } })
    expect(rowsOf(place(value, 'Boat'))).toMatchObject([{ title: 'Usual size', checked: true, action: { do: 'new', service: 'boat' } }])
    expect(place(value, 'Boat').preferred).toBe('sandbox-new-boat')
  })
})

test('the arrow keys go around the ends', () => {
  const sizes = rowsOf(place(input({ sandbox: on }), 'Boat'))
  expect(stepRow(sizes, 'sandbox-new-boat-s', -1)).toBe('sandbox-new-boat-m')
  expect(stepRow(sizes, 'sandbox-new-boat-m', 1)).toBe('sandbox-new-boat-s')
})

describe('the panel’s height', () => {
  const height = (value: RunOnInput, at = 0) => { const places = runOnPlaces(value); return panelHeight(places[at]!, places) }

  test('is what the shown place needs', () => {
    expect(height(input({ choices: [here, studio], chosen: here }))).toBe(4 + 2 * 30 + 4)
    expect(height(input({ sandbox: { ...on, offers: [] } }))).toBe(4 + 30 + 9 + 30 + 4)
    const both = input({ choices: [here, studio], chosen: here, sandbox: on })
    // The rail: two places with a line between them.
    expect(height(both)).toBe(2 * 6 + 3 + 2 * 30 + 9 + 2 * 2)
    expect(height(both, 1)).toBe(4 + 35 + 2 * 30 + 4)
  })

  test('stops at the model picker’s, where the edge cuts through a row', () => {
    const many = { ...boat, sizes: Array.from({ length: 20 }, (_, i) => size(String(i), i + 1, 4, 10_000)) }
    expect(height(input({ sandbox: { ...on, offers: [many] } }), 1)).toBe(4 + 35 + 11 * 30 + 18)
  })
})

describe('the chip', () => {
  const words = (value: RunOnInput) => { const { name, detail } = runOnLabel(value); return [name, detail] }
  const wants = (target: RunOnInput['sandbox']['target']) => input({ sandbox: { ...on, offers: [twice], wanted: true, target, existing: [box('1')] } })

  test('names the computer', () => {
    expect(words(input())).toEqual(['This computer', undefined])
    expect(words(input({ choices: [here, studio], chosen: studio }))).toEqual(['Studio PC', undefined])
  })

  test('names the service and the size, with the memory only where the CPUs fit several', () => {
    expect(words(wants({ service: 'boat', size: 's' }))).toEqual(['Boat', '2 CPUs'])
    expect(words(wants({ service: 'boat', size: 'm' }))).toEqual(['Boat', '4 CPUs, 8 GB'])
    expect(words(wants({ service: 'boat', boxId: '1' }))).toEqual(['acme-web-1', undefined])
    expect(words(wants(null))).toEqual(['New sandbox', undefined])
  })
})

describe('systems', () => {
  const instabox: SandboxOffer = { service: 'instabox', name: 'instabox', sizes: [size('2x4', 2, 4, 17_000), size('4x8', 4, 8, 34_000)], systems: [{ system: 'standard', in_chats: true }, { system: 'omarchy', in_chats: true }, { system: 't3os', in_chats: true }, { system: 'android' }] }
  const both = { ...on, offers: [boat, instabox] }

  test('are a choice only where a service has several, without the phone, and the project’s last one is chosen', () => {
    const at = (system?: 'omarchy' | 'android') => place(input({ sandbox: { ...both, last: { sizes: {}, system } } }), 'instabox').systems
    expect(at()).toEqual({ options: ['standard', 'omarchy', 't3os'], value: 'standard' })
    expect(at('omarchy')?.value).toBe('omarchy')
    expect(at('android')?.value).toBe('standard')
    expect(place(input({ sandbox: both }), 'Boat').systems).toBeUndefined()
  })

  test('the arrow keys stop at the ends', () => {
    const { options } = place(input({ sandbox: both }), 'instabox').systems!
    expect([stepSystem(options, 'standard', 1), stepSystem(options, 'standard', -1), stepSystem(options, 't3os', 1)]).toEqual(['omarchy', undefined, undefined])
  })

  test('are named only when it isn’t Standard', () => {
    const label = (system?: 'omarchy') => runOnLabel(input({ sandbox: { ...both, wanted: true, target: { service: 'instabox', size: '4x8', ...(system ? { system } : {}) } } })).detail
    expect([label(), label('omarchy')]).toEqual(['4 CPUs', 'Omarchy · 4 CPUs'])
    const there = input({ sandbox: { ...both, existing: [box('1', { service: 'instabox', system: 'omarchy' }), box('2', { service: 'instabox' })] } })
    expect(place(there, 'instabox').sections[1]!.rows.map((row) => row.detail)).toEqual(['Omarchy · Asleep · Thread 1', 'Asleep · Thread 2'])
  })
})
