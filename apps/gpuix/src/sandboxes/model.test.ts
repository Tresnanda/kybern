import { describe, expect, test } from 'bun:test'
import type { SandboxServiceInfo, SandboxSignIn, SandboxSizeInfo, SandboxStage, Thread, ThreadStatus } from '../../../../packages/kybern-client/src/types.ts'
import { agentBlocker, canStart, defaultSandbox, joinableSandboxes, placeLabel, preferredSize, sandboxGroups, sandboxOffers, settledTarget, setupState, signedInResult } from './model.ts'

const at = (minute: number) => `2026-12-29T10:${String(minute).padStart(2, '0')}:00Z`
const thread = (id: string, stage: SandboxStage, minute: number, more: { box?: string; name?: string; size?: string; status?: ThreadStatus; project?: string } = {}): Thread => ({
  id, title: `Thread ${id}`, project_id: more.project ?? 'web', status: more.status ?? (stage === 'working' ? 'running' : 'idle'), provider: { kind: 'claude-code', instance: 'default' },
  sandbox: { service: 'boat', box_id: more.box ?? `box-${id}`, state: stage === 'asleep' ? 'asleep' : 'awake', stage, since: at(minute), ...(more.size ? { size: more.size } : {}), ...(more.name ? { name: more.name } : {}) },
} as Thread)
const shape = (threads: Thread[]) => sandboxGroups(threads).map((group) => [group.id, group.rows.map((row) => row.thread.id)])

describe('the page', () => {
  test('what waits for the person comes first, then what works, then what sleeps; empty groups are left out', () => {
    expect(shape([
      thread('asleep', 'asleep', 1),
      thread('done', 'idle', 9),
      thread('asks', 'working', 2, { status: 'awaiting-approval' }),
      thread('failed', 'failed', 3),
      thread('works', 'working', 4),
      thread('starts', 'starting', 5),
    ])).toEqual([['needs', ['failed', 'asks', 'done']], ['working', ['starts', 'works']], ['asleep', ['asleep']]])
    expect(shape([thread('a', 'asleep', 1)])).toEqual([['asleep', ['a']]])
  })

  test('a thread without a sandbox, an archived one and one whose sandbox was deleted are not on it', () => {
    const plain = { ...thread('plain', 'idle', 1), sandbox: null }
    expect(shape([plain, thread('gone', 'deleted', 1), thread('old', 'asleep', 1, { status: 'archived' })])).toEqual([])
  })

  test('threads that share a sandbox stand together and name each other across groups', () => {
    const groups = sandboxGroups([thread('a', 'working', 9, { box: 'one' }), thread('b', 'working', 5), thread('c', 'working', 1, { box: 'one' }), thread('d', 'idle', 2, { box: 'one' })])
    const working = groups.find((group) => group.id === 'working')!.rows
    expect(working.map((row) => row.thread.id)).toEqual(['a', 'c', 'b'])
  })

  test('a row says its project once: a sandbox named after it stands alone', () => {
    const place = (name: string | undefined, project: string | undefined) => placeLabel({ thread: thread('a', 'working', 1, name ? { name } : {}), state: null as never }, project)
    expect(place('acme-web-2', 'acme-web')).toBe('acme-web-2')
    expect(place('acme-web-2', 'Acme Web')).toBe('acme-web-2')
    expect(place('coupon-lab', 'acme-web')).toBe('acme-web · coupon-lab')
    expect(place('acme-web-2', 'acme')).toBe('acme · acme-web-2')
    expect(place(undefined, 'acme-web')).toBe('acme-web · Boat')
    expect(place('kybern-2', '設計')).toBe('設計 · kybern-2')
  })
})

const service = (id: string, connected = true, refused = false): SandboxServiceInfo => ({ id, name: id === 'boat' ? 'Boat' : 'instabox', connected, ...(refused ? { problem: { kind: 'signed_out' as const } } : {}) })
const signIn = (agent: SandboxSignIn['agent'], status: SandboxSignIn['status'], more: Partial<SandboxSignIn> = {}): SandboxSignIn => ({ agent, status, methods: ['api_key'], ...more })
const size = (id: string, cpus: number, isDefault = false): SandboxSizeInfo => ({ id, cpus, memory_mb: cpus * 2048, ...(isDefault ? { default: true } : {}) })

describe('setup', () => {
  test('needs a service whose key works and one agent', () => {
    expect(setupState([service('boat', false)], [signIn('codex', 'signed_in')])).toMatchObject({ connected: false, signedIn: true, ready: false })
    expect(setupState([service('boat', true, true)], [signIn('codex', 'signed_in')]).ready).toBe(false)
    expect(setupState([service('boat')], [signIn('claude-code', 'expired')]).ready).toBe(false)
    expect(setupState([service('boat')], [signIn('claude-code', 'signed_in')]).ready).toBe(true)
  })

  test('an agent signed in at the connected service itself is enough', () => {
    const there = signIn('claude-code', 'signed_out', { services: [{ service: 'boat', through: 'service', service_has: true }] })
    expect(setupState([service('boat')], [there])).toMatchObject({ signedIn: true, ready: true })
    expect(setupState([service('boat', false)], [there]).signedIn).toBe(false)
    expect(signedInResult(setupState([service('boat')], [there]))).toBe('Claude Code at Boat')
    expect(signedInResult(setupState([service('boat')], [there, signIn('codex', 'signed_in')]))).toBe('Claude Code, Codex')
  })

  test('a service that can’t say what it has lets the person go on, without claiming a sign-in', () => {
    const unknown = signIn('claude-code', 'signed_out', { services: [{ service: 'instabox', through: 'nobody' }] })
    expect(setupState([service('instabox')], [unknown])).toMatchObject({ signedIn: false, maybeAt: ['instabox'], ready: true })
    expect(setupState([service('instabox', false)], [unknown]).ready).toBe(false)
    expect(canStart([service('instabox')], [signIn('claude-code', 'signed_out', { services: [{ service: 'instabox', through: 'nobody', service_has: false }] })])).toBe(false)
  })

  test('a sign-in that waits for the GitHub switch isn’t set up, but the daemon decides for the project', () => {
    const kept = signIn('claude-code', 'signed_out', { services: [{ service: 'boat', through: 'nobody', service_has: true }] })
    expect(setupState([service('boat')], [kept]).ready).toBe(false)
    expect(canStart([service('boat')], [kept])).toBe(true)
    expect(agentBlocker('claude-code', [kept], 'boat')).toBeNull()
  })

  test('an agent is stopped by a missing sign-in, unless the service has one or may have one', () => {
    const list = [
      signIn('claude-code', 'signed_in'),
      signIn('cursor', 'signed_out', { services: [{ service: 'boat', through: 'service', service_has: true }, { service: 'instabox', through: 'nobody', service_has: false }] }),
      signIn('codex', 'signed_out', { services: [{ service: 'instabox', through: 'nobody' }] }),
      signIn('pi', 'signed_out', { prefer: 'kybern', services: [{ service: 'instabox', through: 'nobody' }] }),
    ]
    expect(agentBlocker('codex', list, 'instabox')).toBeNull()
    expect(agentBlocker('pi', list, 'instabox')).toBe('signed_out')
    expect(agentBlocker('claude-code', list)).toBeNull()
    expect(agentBlocker('cursor', list, 'instabox')).toBe('signed_out')
    expect(agentBlocker('cursor', list, 'boat')).toBeNull()
    expect(agentBlocker('antigravity', list)).toBe('unsupported')
  })
})

describe('Run on', () => {
  const offers = sandboxOffers([service('boat'), service('instabox'), service('other', false)], { boat: [size('s', 2), size('m', 4, true), size('l', 8)] })
  const none = { sizes: {} }

  test('offers the connected services, with every size they have', () => {
    expect(offers.map((offer) => [offer.name, offer.sizes.map((item) => item.id)])).toEqual([['Boat', ['s', 'm', 'l']], ['instabox', []]])
  })

  test('starts with the size used last there, and the service’s own the first time or when that one is gone', () => {
    expect(preferredSize(offers[0]!, undefined)).toBe('m')
    expect(preferredSize(offers[0]!, 'l')).toBe('l')
    expect(preferredSize(offers[0]!, 'standard')).toBe('m')
    // Its sizes aren't read yet: keep what was used, it is checked once they are.
    expect(preferredSize(offers[1]!, 'l')).toBe('l')
  })

  test('remembers the service, and the size of each', () => {
    const last = { service: 'instabox', sizes: { boat: 'l' } }
    expect(defaultSandbox(offers, none)).toEqual({ service: 'boat', size: 'm' })
    expect(defaultSandbox(offers, last)).toEqual({ service: 'instabox' })
    expect(defaultSandbox(offers, { ...last, service: 'gone' })).toEqual({ service: 'boat', size: 'l' })
    expect(defaultSandbox([], last)).toBeNull()
  })

  test('lists the project’s sandboxes a thread can join, once each, with what is in them', () => {
    const boxes = joinableSandboxes([
      thread('a', 'working', 5, { box: 'one', name: 'acme-web-2' }), thread('b', 'idle', 3, { box: 'one', size: 'l', name: 'acme-web-2' }),
      // From a daemon that gives them no name: what is in it says which one it is.
      thread('c', 'asleep', 9),
      thread('other', 'working', 9, { project: 'api' }), thread('failed', 'failed', 9), thread('saving', 'saving', 9),
    ], 'web')
    expect(boxes).toEqual([
      { boxId: 'box-c', service: 'boat', name: 'Thread c', state: 'Asleep' },
      { boxId: 'one', service: 'boat', name: 'acme-web-2', title: 'Thread a', state: '1 agent working', size: 'l' },
    ])
    expect(settledTarget({ service: 'boat', boxId: 'one' }, offers, boxes, none)).toEqual({ service: 'boat', boxId: 'one' })
    expect(settledTarget({ service: 'boat', boxId: 'gone' }, offers, boxes, { sizes: { boat: 'l' } })).toEqual({ service: 'boat', size: 'l' })
    expect(settledTarget({ service: 'gone', size: 's' }, offers, boxes, none)).toEqual({ service: 'boat', size: 'm' })
    expect(settledTarget({ service: 'boat', size: 'l', fresh: true }, offers, boxes, none)).toEqual({ service: 'boat', size: 'l', fresh: true })
  })

  test('a sandbox another machine keeps is joined there', () => {
    const boxes = joinableSandboxes([thread('here', 'idle', 1), thread('there', 'idle', 2)], 'web', (item) => (item.id === 'there' ? 'studio' : undefined))
    expect(boxes.map((box) => [box.boxId, box.home])).toEqual([['box-there', 'studio'], ['box-here', undefined]])
    expect(settledTarget({ service: 'boat', boxId: 'box-there' }, offers, boxes, none)).toEqual({ service: 'boat', boxId: 'box-there', home: 'studio' })
    expect(settledTarget({ service: 'boat', boxId: 'box-here' }, offers, boxes, none)).toEqual({ service: 'boat', boxId: 'box-here' })
  })
})
