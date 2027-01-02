import { expect, test } from 'bun:test'
import type { ConnectDevice, TokenInfo } from '../../../../packages/kybern-client/src/types.ts'
import { accessOf } from './phonesModel.ts'

const now = Date.parse('2027-01-01T12:00:00Z')
const device = (id: string, name: string, over: Partial<ConnectDevice> = {}) => ({ id, name, os: 'android', added_at: '2026-12-20T00:00:00Z', last_active_at: '2027-01-01T11:59:00Z', ...over }) as unknown as ConnectDevice
const token = (id: string, label: string, over: Partial<TokenInfo> = {}) => ({ id, label, scopes: [], revoked: false, created_at: '2026-12-25T00:00:00Z', last_used_at: '2027-01-01T10:00:00Z', ...over }) as unknown as TokenInfo
const of = (devices: ConnectDevice[], tokens: TokenInfo[], over: object = {}) => accessOf({ devices, tokens, computers: ['MacBook Pro', 'Studio PC'], now, ...over })

test('a phone that signed in and paired is one phone, and its pairings go with it', () => {
  const { phones, others } = of([device('p', 'Pixel 9')], [token('a', 'Pixel 9'), token('b', 'Pixel 9 (via Studio PC)'), token('c', 'iPad')])
  expect(phones.map((phone) => [phone.name, phone.onAccount, phone.tablet, phone.tokens, phone.status])).toEqual([
    ['iPad', false, true, ['c'], 'Last seen 2h ago'],
    ['Pixel 9', true, false, ['a', 'b'], 'Active now'],
  ])
  expect(others).toEqual([])
})

test('a pairing the daemon ties to the account is that phone or computer, whatever it is called', () => {
  const made = (id: string, label: string, kind: 'device' | 'machine', of: string) => token(id, label, { connect: { kind, id: of } })
  const { phones, others } = of([device('p', 'Kitchen phone'), device('q', 'Pixel 9')], [made('a', 'Pixel 9', 'device', 'p'), made('b', 'build-server', 'machine', 'm'), token('c', 'Pixel 9'), made('d', 'Studio PC', 'device', 'q')], { computerIds: ['m'] })
  expect(phones.map((phone) => [phone.name, phone.tokens])).toEqual([['Kitchen phone', ['a']], ['Pixel 9', ['c', 'd']]])
  expect(others).toEqual([])
  // One whose entry isn't listed still stands on its own, so it can be taken away.
  expect(of([], [made('b', 'build-server', 'machine', 'm')]).others.map((item) => item.name)).toEqual(['build-server'])
  expect(of([], [made('a', 'Pixel 9', 'device', 'gone')]).phones.map((phone) => phone.name)).toEqual(['Pixel 9'])
})

test('a pairing without a name is the one phone it can be, and stays apart when it could be two', () => {
  const nameless = token('a', 'Kybern mobile')
  expect(of([device('p', 'Pixel 9')], [nameless]).phones.map((phone) => [phone.name, phone.tokens])).toEqual([['Pixel 9', ['a']]])
  expect(of([device('p', 'Pixel 9'), device('q', 'Galaxy S24')], [nameless]).phones.map((phone) => phone.name)).toEqual(['Galaxy S24', 'Phone', 'Pixel 9'])
})

test('access that is no phone in use stays visible apart from them, so it can still be taken away', () => {
  const left = token('a', 'Kybern mobile', { created_at: '2026-11-01T00:00:00Z', last_used_at: '2026-12-01T00:00:00Z' })
  const { phones, others } = of([device('p', 'Pixel 9')], [left, token('b', 'Kybern Desktop (via Old laptop)'), token('c', 'Kybern Desktop (via Studio PC)'), token('d', 'bootstrap')])
  expect(phones.map((phone) => phone.name)).toEqual(['Pixel 9'])
  expect(others.map((item) => [item.id, item.name])).toEqual([['b', 'Old laptop'], ['a', 'An earlier phone']])
})

test('without an account every pairing is a phone, one without a name too', () => {
  const { phones, others } = of([], [token('a', 'Kybern mobile'), token('b', 'iPad')])
  expect([phones.map((phone) => phone.name), others]).toEqual([['iPad', 'Phone'], []])
})

test('a phone that waits for approval, or whose pairing was revoked, is not in the list', () => {
  expect(of([device('p', 'Pixel 9')], [token('a', 'iPad', { revoked: true })], { waiting: ['p'] })).toEqual({ phones: [], others: [] })
})
