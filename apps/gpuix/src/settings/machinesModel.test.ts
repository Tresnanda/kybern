import { expect, test } from 'bun:test'
import type { ConnectMachine, KeepReachableStatus, MachineCard } from '../../../../packages/kybern-client/src/types.ts'
import type { MachineRow } from '../machines/index.ts'
import { footerText } from '../machines/format.ts'
import { buildCards, doctorRows, doctorSummary, nameTrouble, outboxRows, reachableRow, tailscaleTrouble } from './machinesModel.ts'

const row = (over: Partial<MachineRow> & { machineId: string; name: string }): MachineRow => ({ status: 'online', offline: false, isLocal: false, glyph: { letter: over.name[0]!, hue: 10 }, showGlyph: true, member: true, paused: false, ...over })
const member = (over: Partial<MachineCard> & { machine_id: string; name: string }): MachineCard => ({ os: 'linux', status: 'online', ...over })

test('a card: status, facts, harnesses, relay name, and whether it is behind', () => {
  const cards = buildCards({
    rows: [row({ machineId: 'mac', name: 'This Mac', isLocal: true, version: '0.19.0' }), row({ machineId: 'vps', name: 'VPS', status: 'relaying', route: 'relay', version: '0.18.0' }), row({ machineId: 'sat', name: 'satyamas', status: 'offline', offline: true, lastSeenAt: 0 })],
    members: [member({ machine_id: 'mac', name: 'Mac', os: 'macos' }), member({ machine_id: 'vps', name: 'VPS', ts_name: 'vps.tail.ts.net', relay_via: 'mac', harnesses: [{ kind: 'claude-code', available: true, signed_in: false }] }), member({ machine_id: 'sat', name: 'satyamas', os: 'windows', status: 'offline' })],
    infos: { sat: { cpu: { model: 'Ryzen', logical_cores: 12 } } },
    behind: new Set(['mac', 'vps']),
    now: 3 * 3600_000,
  })
  const [mac, vps, sat] = cards
  expect([mac!.os, mac!.osLabel, mac!.version]).toEqual(['macos', 'macOS', '0.19.0'])
  expect(mac!.canPause).toBe(false)
  expect(mac!.behind).toBe(false)
  // How it is reached is for its sheet; the row says what matters there.
  expect([vps!.status, vps!.way]).toEqual(['Online', 'Through This Mac'])
  expect([mac!.way, sat!.way]).toEqual([null, null])
  expect([vps!.os, vps!.tsName, vps!.version]).toEqual(['linux', 'vps.tail.ts.net', '0.18.0'])
  expect(vps!.harnesses).toEqual([{ kind: 'claude-code', label: 'Claude', signedOut: true }])
  expect(vps!.behind).toBe(true)
  expect(sat!.status).toBe('Offline · last seen 3h ago')
  expect(sat!.specs).toEqual({ cpu: 'Ryzen', cores: '12 cores', memory: null, gpus: [] })
  expect(sat!.canPause).toBe(true)
})

test('a saved machine that is not in the network cannot be paused or renamed', () => {
  const [card] = buildCards({ rows: [row({ machineId: 'old', name: 'Old box', member: false })], members: [], infos: {} })
  expect([card!.canPause, card!.canRename, card!.member]).toEqual([false, false, false])
})

test('a card names the machine without .local and lists only installed harnesses', () => {
  const [card] = buildCards({
    rows: [row({ machineId: 'mac', name: 'Treshnandas-Macbook.local', isLocal: true })],
    members: [member({ machine_id: 'mac', name: 'Treshnandas-Macbook.local', os: 'macos' })],
    infos: { mac: { cpu: { model: 'Apple M1', logical_cores: 8 }, gpu: ['Apple M1'], mem: { total_bytes: 16 * 2 ** 30 }, harnesses: [{ kind: 'claude-code', available: true, signed_in: true, version: '2.1.312 (Claude Code)' }, { kind: 'codex', available: false }] } },
  })
  expect(card!.name).toBe('Treshnandas-Macbook')
  expect(card!.specs).toEqual({ cpu: 'Apple M1', cores: '8 cores', memory: '16 GB', gpus: [] })
  expect(card!.harnesses).toEqual([{ kind: 'claude-code', label: 'Claude 2.1.312', signedOut: false }])
})

test('the outbox lists only work that has not arrived, with the actions that make sense', () => {
  const names = new Map([['b', 'satyamas']])
  const item = (over: Record<string, unknown>) => ({ id: 'i', operation_id: 'o', target: 'b', kind: 'thread_send', payload: {}, state: 'queued', attempts: 0, created_at: '', expires_at: '', updated_at: '', ...over }) as never
  const rows = outboxRows([item({ id: '1' }), item({ id: '2', state: 'delivered' }), item({ id: '3', state: 'failed', kind: 'fork', last_error: 'No matching project', attempts: 2 }), item({ id: '4', state: 'expired', kind: 'settings_patch' }), item({ id: '5', state: 'sending' }), item({ id: '6', state: 'cancelled' })], names)
  expect(rows.map((row) => row.id)).toEqual(['1', '3', '4', '5'])
  expect(rows[0]).toEqual({ id: '1', title: 'Message', detail: 'Waiting for satyamas', canRetry: false, canCancel: true })
  expect(rows[1]).toEqual({ id: '3', title: 'Fork of a thread', detail: 'Did not reach satyamas: No matching project', canRetry: true, canCancel: true })
  expect(rows[2]!.detail).toBe('Not delivered to satyamas in time')
  expect(rows[3]).toMatchObject({ detail: 'Sending to satyamas', canCancel: false })
  expect(outboxRows([item({ id: '7', kind: 'move' })], names)[0]).toMatchObject({ title: 'Move of a thread', detail: 'Waiting for satyamas' })
})

test('a name is asked about only where this person can change it, and two of one name come first', () => {
  const card = (machineId: string, name: string, over: object = {}) => ({ machineId, name, member: true, canRename: true, row: { isLocal: false }, ...over })
  expect(nameTrouble([card('a', 'srv1544252'), card('b', 'os-kdi')])).toEqual({ kind: 'made-up', machineId: 'a', name: 'srv1544252' })
  expect(nameTrouble([card('a', 'srv1544252'), card('b', 'Studio PC', { row: { isLocal: true } }), card('c', 'studio pc')])).toEqual({ kind: 'same', machineId: 'c', name: 'studio pc' })
  expect(nameTrouble([card('a', 'ip-10-0-0-1', { member: false }), card('b', '3f9a1c07', { canRename: false })])).toBeNull()
})

test('Tailscale asks for attention only while a computer that needs it is away', () => {
  const off = { enabled: true, tailscale: { installed: true, running: false } } as never
  const [away] = buildCards({ rows: [row({ machineId: 'vps', name: 'VPS', status: 'offline', offline: true })], members: [], infos: {} })
  const [here] = buildCards({ rows: [row({ machineId: 'vps', name: 'VPS' })], members: [], infos: {} })
  expect(tailscaleTrouble(off, [away!])).toBe('stopped')
  expect(tailscaleTrouble(off, [here!])).toBeNull()
  expect(tailscaleTrouble({ enabled: true, tailscale: { installed: false, running: false } } as never, [away!])).toBe('missing')
  expect(tailscaleTrouble({ enabled: false, tailscale: { installed: true, running: false } } as never, [away!])).toBeNull()
})

test('a check run lists failures first with what to do, and says which machine a check is about', () => {
  const report = { generated_at: '2026-10-29T12:00:00Z', checks: [
    { id: 'tailscale.running', status: 'pass' as const, title: 'Tailscale is running' },
    { id: 'peer.reach', status: 'fail' as const, title: 'Cannot reach', next_step: 'Start Kybern on it', machine_id: 'pc' },
    { id: 'version', status: 'warn' as const, title: 'A machine is behind', next_step: 'Update all machines' },
  ] }
  const rows = doctorRows(report, new Map([['pc', 'satyamas']]))
  expect(rows.map((r) => [r.tone, r.title, r.next])).toEqual([
    ['bad', 'satyamas: Cannot reach', 'Start Kybern on it'],
    ['warn', 'A machine is behind', 'Update all machines'],
    ['good', 'Tailscale is running', ''],
  ])
  expect(doctorSummary(report)).toBe('2 of 3 checks need a look')
  expect(doctorSummary({ ...report, checks: [report.checks[0]!] })).toBe('All 1 check passed')
})

test('the reachable row says only what is wrong or why it is fixed, and hides where nothing can be registered', () => {
  const on: KeepReachableStatus = { enabled: true, wanted: true, kind: 'task_scheduler', registered: true, running: false }
  expect(reachableRow(on)).toEqual({ description: null, problem: false, locked: false })
  expect(reachableRow({ ...on, registered: false, error: 'Kybern could not register itself to start at login: Access is denied.' })).toEqual({ description: 'Kybern could not register itself to start at login: Access is denied.', problem: true, locked: false })
  expect(reachableRow({ ...on, external: 'The systemd user service kybernd.service already starts Kybern at login.' })?.locked).toBe(true)
  expect(reachableRow({ ...on, kind: null })).toBeNull()
  expect(reachableRow(undefined)).toBeNull()
})

// ADE-124: the daemon the user is at reached SatyaMas while this app's own connection to it was down, and the page
// said "Offline · last seen 10h ago" while the picker said "Online".
test('a machine the daemon reports online reads online, with a note while this computer is still reaching it', () => {
  const now = Date.parse('2026-11-03T03:05:00Z')
  const rows = [
    row({ machineId: 'mac', name: 'Mac', isLocal: true }),
    row({ machineId: 'sat', name: 'SatyaMas', status: 'offline', offline: true, lastSeenAt: now - 10 * 3600_000, version: '0.21.1' }),
    row({ machineId: 'box', name: 'Box', status: 'offline', offline: true, connecting: true }),
    row({ machineId: 'gone', name: 'Gone', status: 'offline', offline: true, lastSeenAt: now - 10 * 3600_000 }),
  ]
  const members = [
    member({ machine_id: 'mac', name: 'Mac' }),
    member({ machine_id: 'sat', name: 'SatyaMas', last_seen_at: '2026-11-03T03:04:00Z' }),
    member({ machine_id: 'box', name: 'Box' }),
    member({ machine_id: 'gone', name: 'Gone', status: 'offline', last_seen_at: '2026-11-03T02:05:00Z' }),
  ]
  const [, sat, box, gone] = buildCards({ rows, members, infos: {}, now })
  expect([sat!.status, sat!.tone, sat!.reaching, sat!.row.offline]).toEqual(['Online · not reachable from this computer yet', 'warn', true, false])
  expect(sat!.row.lastSeenAt).toBe(Date.parse('2026-11-03T03:04:00Z'))
  expect(box!.status).toBe('Online · connecting…')
  // Offline everywhere: last seen is the daemon's, which saw it an hour ago, not this app ten hours ago.
  expect([gone!.status, gone!.reaching]).toEqual(['Offline · last seen 1h ago', false])
})

// 2026-11-03: this app reached kdi-vps and SatyaMas, but the Mac daemon had no session to either; both read "Online".
test('a machine this app reaches while the daemon here has no session to it says the link is reconnecting', () => {
  const rows = [
    row({ machineId: 'mac', name: 'Mac', isLocal: true }),
    row({ machineId: 'kdi', name: 'kdi-vps' }),
    row({ machineId: 'sat', name: 'SatyaMas' }),
  ]
  const members = [
    member({ machine_id: 'mac', name: 'Mac', status: 'offline' }),
    member({ machine_id: 'kdi', name: 'kdi-vps', status: 'offline' }),
    member({ machine_id: 'sat', name: 'SatyaMas' }),
  ]
  const [mac, kdi, sat] = buildCards({ rows, members, infos: {} })
  expect([kdi!.status, kdi!.tone, kdi!.linkDown, kdi!.row.offline]).toEqual(["Online · this computer's link is reconnecting", 'warn', true, false])
  expect([sat!.status, sat!.linkDown]).toEqual(['Online', false])
  expect(mac!.linkDown).toBe(false)
})

test('the header counts offline machines of the network, not a saved one that is not in it', () => {
  const rows = [
    row({ machineId: 'mac', name: 'Mac', isLocal: true }),
    row({ machineId: 'sat', name: 'SatyaMas', status: 'offline', offline: true }),
    row({ machineId: 'old', name: 'This Mac', status: 'unpaired', offline: true, member: false }),
    row({ machineId: 'kdi', name: 'kdi', status: 'paused', offline: true, paused: true }),
  ]
  const cards = buildCards({ rows, members: [member({ machine_id: 'mac', name: 'Mac' }), member({ machine_id: 'sat', name: 'SatyaMas' })], infos: {} })
  expect(footerText(cards.map((card) => card.row))).toBe('4 machines · 1 paused')
  expect(footerText(rows)).toBe('4 machines · 1 offline · 1 paused')
})

test('a computer of the Connect account is one card in the list, and says how it is reached or what it waits for', () => {
  const account = (id: string, name: string, over: Partial<ConnectMachine> = {}): ConnectMachine => ({ id, name, os: 'linux', online: true, last_active_at: '2027-01-01T10:00:00Z', this_machine: false, member: false, ...over })
  const cards = buildCards({
    rows: [
      row({ machineId: 'mac', name: 'This computer', isLocal: true, member: false }),
      row({ machineId: 'studio', name: 'Studio PC', member: false, connect: true, route: 'connect' }),
      row({ machineId: 'asks', name: 'Office PC', member: false, connect: true, status: 'offline', offline: true, errorCode: 'waiting_for_approval', approvalCode: '0427' }),
    ],
    members: [], infos: {}, selfName: 'MacBook Pro', now: Date.parse('2027-01-01T12:00:00Z'),
    account: [account('mac', 'MacBook Pro', { this_machine: true }), account('studio', 'Studio PC'), account('asks', 'Office PC'), account('away', 'Home server', { online: false })],
  })
  expect(cards.map((card) => [card.name, card.status])).toEqual([
    ['MacBook Pro', 'Online'],
    ['Studio PC', 'Online'],
    ['Office PC', 'Waiting to be allowed there · code 0427'],
    // This app has no way to it, and it is on the account all the same.
    ['Home server', 'Offline · last seen 2h ago'],
  ])
})
