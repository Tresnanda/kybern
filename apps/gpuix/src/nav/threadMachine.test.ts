// A thread of another machine stays that machine's after an action on it: its daemon's answer names no machine.
import { afterAll, beforeEach, expect, mock, test } from 'bun:test'
import type { Thread } from '../../../../packages/kybern-client/src/types.ts'
import type { StateThread } from '../machines/merged.ts'

// Copy the exports: the module namespace has live bindings that mock.module replaces.
const real = { ...await import('../machines/index.ts') }
const calls: string[] = []
const patched: string[] = []
const answer = (patch = {}) => ({ id: 't', title: 't', project_id: 'p-vps', status: 'idle', pinned: false, updated_at: '2027-01-01T00:00:00Z', last_seq: 1, provider: { kind: 'codex', instance: 'default' }, ...patch }) as unknown as Thread
const hub = {
  localMachineId: 'mac', machineCount: 2, machineOfThread: () => 'mac',
  clientFor: (machineId: string) => ({ call: async (method: string, params: { done?: boolean }) => { calls.push(`${machineId} ${method}`); return answer(params.done ? { older_at: 'now', done_at: 'now' } : {}) } }),
  set: { patchThread: (machineId: string, thread: Thread) => { patched.push(`${machineId} ${thread.id}`); return true } },
}
mock.module('../machines/index.ts', () => ({ ...real, machineHub: () => hub }))
const state = { ...await import('../state.ts') }
const { getState, machineOfThreadId, set } = state
// Other files replace `threadClient` for the whole process; this one asks the real lookup.
mock.module('../state.ts', () => ({ ...state, threadClient: (id: string) => hub.clientFor(machineOfThreadId(id) ?? 'mac') }))
const { updateThread } = await import('./actions.ts')

// Other test files share this process: give them the real module back.
afterAll(() => { mock.module('../machines/index.ts', () => real); mock.module('../state.ts', () => state); set({ threads: [] }) })
beforeEach(() => { calls.length = 0; patched.length = 0 })

test('marked done and taken back, a remote thread keeps its machine and project', async () => {
  set({ threads: [{ ...answer(), project_id: 'p-mac', ownProjectId: 'p-vps', machineId: 'vps' } as StateThread] })
  await updateThread('t', { done: true })
  expect(getState().threads).toMatchObject([{ id: 't', done_at: 'now', machineId: 'vps', project_id: 'p-mac', ownProjectId: 'p-vps' }])
  await updateThread('t', { done: false })
  // Both went to the thread's own machine; the second used to reach this one, which doesn't know the thread.
  expect(calls).toEqual(['vps threads.update', 'vps threads.update'])
  expect(patched).toEqual(['vps t', 'vps t'])
})
