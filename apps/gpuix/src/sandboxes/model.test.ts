import { describe, expect, test } from 'bun:test'
import type { SandboxAhead, SandboxListItem, SandboxServiceInfo, SandboxSignIn, SandboxSizeInfo, SandboxStage, SandboxSystem, Thread, ThreadStatus } from '../../../../packages/kybern-client/src/types.ts'
import { agentBlocker, canStart, defaultSandbox, forChats, joinableSandboxes, preferredSize, sandboxOffers, settledTarget, setupState, signedInResult, withAhead, withListed } from './model.ts'
import { withChanged } from './ahead.ts'

const at = (minute: number) => `2026-12-29T10:${String(minute).padStart(2, '0')}:00Z`
const thread = (id: string, stage: SandboxStage, minute: number, more: { box?: string; name?: string; size?: string; system?: SandboxSystem; status?: ThreadStatus; project?: string } = {}): Thread => ({
  id, title: `Thread ${id}`, project_id: more.project ?? 'web', status: more.status ?? (stage === 'working' ? 'running' : 'idle'), provider: { kind: 'claude-code', instance: 'default' },
  sandbox: { service: 'boat', box_id: more.box ?? `box-${id}`, state: stage === 'asleep' ? 'asleep' : 'awake', stage, since: at(minute), ...(more.size ? { size: more.size } : {}), ...(more.system ? { system: more.system } : {}), ...(more.name ? { name: more.name } : {}) },
} as Thread)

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

  test('a chat without another choice goes into the sandbox that was made for its project', () => {
    const made = (box_id: string, more: Partial<SandboxAhead> = {}): SandboxAhead => ({ box_id, project_id: 'web', service: 'boat', name: `web-${box_id}`, state: 'asleep', stage: 'ready', since: at(1), threads: 0, ...more })
    const threads = [thread('old', 'idle', 5), thread('going', 'saving', 6, { box: 'going' })]
    const existing = withAhead(joinableSandboxes(threads, 'web'), [{ box: made('one') }, { box: made('box-old') }, { box: made('going') }, { box: made('broken', { stage: 'failed' }) }, { box: made('leaving', { deleting: true }) }], threads)
    expect(existing.map((box) => [box.boxId, box.state])).toEqual([['one', 'Asleep'], ['box-old', 'Awake']])
    expect(defaultSandbox(offers, none, existing)).toEqual({ service: 'boat', boxId: 'one' })
    // Also after a chat went to a sandbox that is gone since, but not where the person chose a new one.
    expect(settledTarget({ service: 'boat', size: 'l' }, offers, existing, none)).toEqual({ service: 'boat', boxId: 'one' })
    expect(settledTarget({ service: 'boat', size: 'l', fresh: true }, offers, existing, none)).toEqual({ service: 'boat', size: 'l', fresh: true })
    expect(settledTarget({ service: 'instabox' }, offers, existing, none)).toEqual({ service: 'instabox' })
    expect(withChanged([made('one')], made('two', { stage: 'making' })).map((box) => box.box_id)).toEqual(['two', 'one'])
    expect(withChanged([made('one'), made('two')], made('one', { stage: 'deleted' })).map((box) => box.box_id)).toEqual(['two'])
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

  const kept = (box_id: string, more: Partial<SandboxListItem> & { machineId?: string } = {}) => ({ box_id, name: `web-${box_id}`, service: 'boat', project_id: 'web', state: 'asleep' as const, used_by: [], created_at: at(1), ...more })

  test('one where only agents work is listed too, with the thread that started them', () => {
    const lead = { thread_id: 'lead', title: 'Rebuild the checkout', provider: 'claude-code' as const, inside: false, agents: ['a', 'b'] }
    const boxes = withListed([], [kept('agents', { machineId: 'studio', cpus: 8, memory_mb: 16_384, used_by: [lead] })], offers, [])
    expect(boxes).toEqual([{ boxId: 'agents', service: 'boat', home: 'studio', name: 'web-agents', state: 'Asleep', title: 'Rebuild the checkout', size: 'l' }])
    expect(settledTarget({ service: 'boat', boxId: 'agents' }, offers, boxes, none)).toEqual({ service: 'boat', boxId: 'agents', home: 'studio' })
    // Only one that was made for the project is taken without a choice.
    expect(defaultSandbox(offers, none, boxes)).toEqual({ service: 'boat', size: 'm' })
  })

  test('the machines’ lists add only what can be joined and isn’t there yet', () => {
    const threads = [thread('a', 'working', 5, { box: 'one', name: 'web-one' }), thread('b', 'failed', 6, { box: 'two' })]
    const boxes = withListed(joinableSandboxes(threads, 'web'), [
      kept('template', { prepared: true }), kept('made', { ahead: true }), kept('broken', { state: 'failed' }), kept('leaving', { state: 'deleting' }),
      kept('one'), kept('two'), kept('old'), kept('on', { state: 'on' }), kept('new', { created_at: at(9) }),
    ], offers, threads)
    expect(boxes.map((box) => [box.boxId, box.state])).toEqual([['one', '1 agent working'], ['on', 'Awake'], ['new', 'Asleep'], ['old', 'Asleep']])
  })

  test('a sandbox another machine keeps is joined there', () => {
    const boxes = joinableSandboxes([thread('here', 'idle', 1), thread('there', 'idle', 2)], 'web', (item) => (item.id === 'there' ? 'studio' : undefined))
    expect(boxes.map((box) => [box.boxId, box.home])).toEqual([['box-there', 'studio'], ['box-here', undefined]])
    expect(settledTarget({ service: 'boat', boxId: 'box-there' }, offers, boxes, none)).toEqual({ service: 'boat', boxId: 'box-there', home: 'studio' })
    expect(settledTarget({ service: 'boat', boxId: 'box-here' }, offers, boxes, none)).toEqual({ service: 'boat', boxId: 'box-here' })
  })
})

describe('systems', () => {
  const systems = [{ system: 'standard' as const, in_chats: true }, { system: 'omarchy' as const, in_chats: true }, { system: 'android' as const, min_cpus: 4 }]
  const offers = sandboxOffers([service('boat'), { ...service('instabox'), systems }], { boat: [size('s', 2)], instabox: [size('2x4', 2), size('4x8', 4, true)] })
  const last = { service: 'instabox', sizes: {} }
  const made = (box_id: string, more: Partial<SandboxAhead> = {}) => ({ box: { box_id, project_id: 'web', service: 'instabox', name: box_id, state: 'asleep' as const, stage: 'ready' as const, since: at(1), threads: 0, ...more } })

  test('a new chat gets the project’s last one, where the service has it', () => {
    expect(defaultSandbox(offers, last)).toEqual({ service: 'instabox', size: '4x8' })
    expect(defaultSandbox(offers, { ...last, system: 'omarchy' })).toEqual({ service: 'instabox', size: '4x8', system: 'omarchy' })
    expect(settledTarget({ service: 'instabox', size: '2x4', fresh: true }, offers, [], { ...last, system: 'omarchy' })).toEqual({ service: 'instabox', size: '2x4', system: 'omarchy', fresh: true })
    // Boat has one, and so has instabox on a machine with an older Kybern. A phone is no place to work.
    expect(settledTarget({ service: 'boat' }, offers, [], { ...last, system: 'omarchy' })).toEqual({ service: 'boat', size: 's' })
    expect(defaultSandbox(sandboxOffers([service('instabox')], {}), { ...last, system: 'omarchy' })).toEqual({ service: 'instabox' })
    expect(defaultSandbox(offers, { ...last, system: 'android' })).toEqual({ service: 'instabox', size: '4x8' })
  })

  test('a sandbox made ahead is taken only by a chat that wants what it runs', () => {
    const existing = withAhead([], [made('arch', { system: 'omarchy' }), made('usual')], [])
    expect(defaultSandbox(offers, last, existing)).toEqual({ service: 'instabox', boxId: 'usual' })
    expect(defaultSandbox(offers, { ...last, system: 'omarchy' }, existing)).toEqual({ service: 'instabox', boxId: 'arch', system: 'omarchy' })
    expect(defaultSandbox(offers, last, existing.slice(0, 1))).toEqual({ service: 'instabox', size: '4x8' })
    expect(settledTarget({ service: 'instabox' }, offers, existing.slice(1), { ...last, system: 'omarchy' })).toEqual({ service: 'instabox', size: '4x8', system: 'omarchy' })
  })

  test('the ones that are there say what they run, and a phone isn’t offered', () => {
    const threads = [thread('a', 'idle', 5, { box: 'arch', system: 'omarchy' })].map((item) => ({ ...item, sandbox: { ...item.sandbox!, service: 'instabox' } }) as Thread)
    const listed = { box_id: 'agents', name: 'agents', service: 'instabox', project_id: 'web', state: 'asleep' as const, used_by: [], created_at: at(1), system: 'omarchy' as const }
    const existing = withListed(withAhead(joinableSandboxes(threads, 'web'), [made('phone', { system: 'android' })], threads), [listed], offers, threads)
    expect(forChats(existing, offers).map((box) => [box.boxId, box.system])).toEqual([['arch', 'omarchy'], ['agents', 'omarchy']])
  })
})
