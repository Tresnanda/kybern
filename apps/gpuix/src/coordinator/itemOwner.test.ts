// #445: a note or task an agent wrote is read on the machine its thread runs on, and once opened the Notes and Tasks pages
// keep writing it there, whatever list they load next.
import { afterEach, expect, test } from 'bun:test'
import type { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import { OfflineError } from '../../../../packages/kybern-client/src/machines.ts'
import { foreignOwner, pinOwner, recordFederation, resetFederated } from '../machines/federated.ts'
import { agentItemClient, agentItemOwner, type ItemOwnerDeps } from './itemOwner.ts'

const client = (name: string) => ({ name }) as unknown as KybernClient
const local = client('local'), pc = client('pc')
const deps = (away = false): ItemOwnerDeps => ({
  machineOf: (threadId) => (threadId === 'on-pc' ? 'pc' : undefined),
  clientFor: (machineId) => { if (away) throw new OfflineError(machineId, true); return machineId === 'pc' ? pc : local },
  local: () => local,
  name: (machineId) => (machineId === 'pc' ? 'SatyaMas' : undefined),
})
afterEach(resetFederated)

test('an item from a thread on another machine is read there, not here', () => {
  expect(agentItemOwner('on-pc', deps())).toEqual({ id: 'pc', name: 'SatyaMas' })
  expect(agentItemClient('on-pc', deps())).toBe(pc)
})

test('an item from a thread here, or with no thread, is read here', () => {
  expect(agentItemOwner('here', deps())).toBeUndefined()
  expect(agentItemClient('here', deps())).toBe(local)
  expect(agentItemClient(undefined, deps())).toBe(local)
})

test('while its machine is away there is nothing to read, so the card keeps what the tool reported', () => {
  expect(agentItemClient('on-pc', deps(true))).toBeNull()
})

test('an opened item keeps its machine when a list without it loads', () => {
  pinOwner('tasks', 'task-1', { id: 'pc', name: 'SatyaMas' })
  recordFederation('tasks', null)
  expect(foreignOwner('tasks', 'task-1')).toEqual({ id: 'pc', name: 'SatyaMas' })
  expect(foreignOwner('notes', 'task-1')).toBeUndefined()
})
