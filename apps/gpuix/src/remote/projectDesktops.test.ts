import { expect, test } from 'bun:test'
import type { SandboxUse, Thread } from '../../../../packages/kybern-client/src/types.ts'
import type { ListedSandbox } from '../sandboxes/listed.ts'
import { desktopsOf, ownDesktop, placesOf } from './projectDesktops.ts'

const use = (thread_id: string, more: Partial<SandboxUse> = {}): SandboxUse => ({ thread_id, title: thread_id, provider: 'claude-code', inside: true, ...more })
const box = (box_id: string, project_id: string, used_by: SandboxUse[], more: Partial<ListedSandbox> = {}): ListedSandbox =>
  ({ box_id, name: box_id, service: 'instabox', project_id, state: 'on', used_by, screen: 'shared', created_at: '2027-01-02T00:00:00Z', ...more })
const thread = { id: 'chat' }
const HERE = [{ home: undefined, projectId: 'web' }]
const boxes = (listed: ListedSandbox[], places: Parameters<typeof desktopsOf>[2] = HERE) => desktopsOf(thread, listed, places).map((one) => one.box)

test('a thread sees the desktops of its own project, on each machine under that machine’s id of it', () => {
  const places = placesOf('web', [{ instances: [{ machineId: 'laptop', project: { id: 'web' } }, { machineId: 'tower', project: { id: 'web-there' } }] }], 'laptop')
  expect(places).toEqual([{ home: undefined, projectId: 'web' }, { home: 'tower', projectId: 'web-there' }])
  const there = { machineId: 'tower' }
  expect(boxes([box('here', 'web', [use('a')]), box('tower-1', 'web-there', [use('b')], there), box('other', 'shop', [use('c')]), box('same-id', 'web', [use('d')], there)], places)).toEqual(['here', 'tower-1'])
  expect(placesOf('alone', [], undefined)).toEqual([{ home: undefined, projectId: 'alone' }])
})

test('the one its agents work in comes first, from any project, and is asked for by such an agent', () => {
  const listed = [box('b1', 'web', [use('a')]), box('b2', 'shop', [use('a'), use('chat', { inside: false, agents: ['agent-1'] })])]
  expect(desktopsOf(thread, listed, HERE).map((one) => [one.box, one.threadId, one.own])).toEqual([['b2', 'agent-1', true], ['b1', 'a', false]])
})

test('one without a screen, without a thread, or that new ones are copied from has no desktop', () => {
  expect(boxes([box('phone', 'web', [use('a')], { screen: undefined }), box('ahead', 'web', [], { ahead: true }), box('template', 'web', [], { prepared: true })])).toEqual([])
})

test('a screen of each agent’s own is kept by the thread, and a sleeping one is asleep', () => {
  expect(desktopsOf(thread, [box('b1', 'web', [use('a')], { screen: 'own', state: 'asleep' })], HERE)[0]).toMatchObject({ id: 'a', stage: 'asleep' })
  const own = { id: 'chat', sandbox: { service: 'instabox', box_id: 'b1', name: 'acme-1', state: 'awake', stage: 'idle', since: '', screen: 'shared' } } as unknown as Thread
  expect(ownDesktop(own)).toMatchObject({ id: 'b1', threadId: 'chat', name: 'acme-1' })
  expect(ownDesktop({ id: 'chat' })).toBeNull()
})
