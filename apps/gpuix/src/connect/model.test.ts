import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ConnectDevice, ConnectStatus } from '../../../../packages/kybern-client/src/types.ts'
import { CHOICE_FILE, offerChoice, recordOffer } from './choice.ts'
import { deviceDetail, joinedNames, offerConnect, renewIn, stepOf, type FlowInput } from './model.ts'

const status = (over: Partial<ConnectStatus> = {}): ConnectStatus => ({ state: 'signed_out', machines: [], devices: [], waiting: [], require_approval: false, allowed: true, ...over })
const account = { id: '1', login: 'octocat' }
const device = (id: string, name = id): ConnectDevice => ({ id, name, os: 'android', last_active_at: '2027-01-01T12:00:00Z', added_at: '2027-01-01T12:00:00Z' })
const step = (over: Partial<FlowInput>) => stepOf({ status: status(), starting: false, error: null, link: null, before: null, adding: false, ...over })

test('it is offered once, and only where it can be used', () => {
  expect(offerConnect({ choice: null, status: status() })).toBe('offer')
  // The daemon hasn't answered, is too old, or has it turned off.
  expect(offerConnect({ choice: null, status: null })).toBe('none')
  expect(offerConnect({ choice: null, status: false })).toBe('none')
  expect(offerConnect({ choice: null, status: status({ allowed: false }) })).toBe('none')
  // "Not now" ends it for good, and so does a sign-in from anywhere else, also after signing out again.
  expect(offerConnect({ choice: 'later', status: status() })).toBe('none')
  expect(offerConnect({ choice: null, status: status({ account }) })).toBe('record')
  expect(offerConnect({ choice: 'signed-in', status: status() })).toBe('none')
})

test('the answer is kept, and the answer to the introduction before it is not one', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'connect-choice-'))
  try {
    writeFileSync(path.join(dir, 'network-intro.json'), JSON.stringify({ choice: 'later' }))
    expect(offerChoice(dir)).toBeNull()
    recordOffer(dir, 'later')
    expect(offerChoice(dir)).toBe('later')
    writeFileSync(path.join(dir, CHOICE_FILE), 'broken')
    expect(offerChoice(dir)).toBeNull()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the scene follows the sign-in from the offer to the phone', () => {
  expect(step({})).toEqual({ kind: 'offer', busy: false })
  expect(step({ starting: true })).toEqual({ kind: 'offer', busy: true })
  const sign_in = { url: 'https://example.com/login/x', code: 'K7QM-2XRD', expires_at: '' }
  expect(step({ status: status({ sign_in }), starting: true })).toEqual({ kind: 'browser', url: sign_in.url, code: sign_in.code })
  const link = { url: 'https://example.com/c#x', expires_at: '' }
  expect(step({ status: status({ account }), link })).toEqual({ kind: 'scan', link })
  expect(step({ status: status({ account, devices: [device('p', 'Pixel 9')] }), before: new Set() })).toEqual({ kind: 'connected', name: 'Pixel 9' })
})

test('an account that has a phone needs no code, unless one was asked for', () => {
  const signedIn = { status: status({ account, devices: [device('p')] }), before: new Set(['p']) }
  expect(step(signedIn)).toEqual({ kind: 'connected', name: null })
  expect(step({ ...signedIn, adding: true })).toEqual({ kind: 'scan', link: null })
})

test('a problem shows until something else happens, and never hides a phone that came', () => {
  const error = new Error('x')
  expect(step({ error })).toEqual({ kind: 'problem', error })
  expect(step({ error, starting: true })).toEqual({ kind: 'offer', busy: true })
  expect(step({ error, status: status({ account }) })).toEqual({ kind: 'problem', error })
  expect(step({ error, status: status({ account, devices: [device('p', 'Pixel 9')] }), before: new Set() })).toEqual({ kind: 'connected', name: 'Pixel 9' })
})

test('the code is replaced before it runs out, and at once after the computer slept', () => {
  const link = { expires_at: '2027-01-01T12:05:00Z' }
  expect(renewIn(link, Date.parse('2027-01-01T12:00:00Z'))).toBe(255_000)
  expect(renewIn(link, Date.parse('2027-01-01T12:04:50Z'))).toBe(0)
  expect(renewIn(link, Date.parse('2027-01-01T13:00:00Z'))).toBe(0)
})

test('a device says what it is and when it was there', () => {
  const now = Date.parse('2027-01-01T12:01:00Z')
  expect(deviceDetail(device('p'), now)).toBe('Android · active now')
  expect(deviceDetail({ os: 'ios', last_active_at: '2027-01-01T10:01:00Z' }, now)).toBe('iOS · last seen 2h ago')
  expect(deviceDetail({ os: '', last_active_at: '2027-01-01T12:00:00Z' }, now)).toBe('Active now')
  expect([joinedNames(['A']), joinedNames(['A', 'B']), joinedNames(['A', 'B', 'C'])]).toEqual(['A', 'A and B', 'A and 2 others'])
})
