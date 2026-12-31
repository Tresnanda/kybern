import { beforeEach, describe, expect, test } from 'bun:test'
import type { Thread } from '../../../../packages/kybern-client/src/types.ts'
import { set } from '../state.ts'
import { doneStep, nextThread, noteListed } from './done.ts'
import { setNav } from './store.ts'

const thread = (id: string, patch = {}) => ({ id, title: id, project_id: 'a', status: 'idle', pinned: false, updated_at: `2026-12-2${id.length}T00:00:00Z`, last_seq: 1, provider: { kind: 'codex', instance: 'default' }, ...patch }) as unknown as Thread
const done = { older_at: '2026-12-10T00:00:00Z', done_at: '2026-12-10T00:00:00Z' }

beforeEach(() => {
  setNav({ activity: {}, unread: {}, pending: {} })
  noteListed(['one', 'two', 'three'])
  set({ sidebarOpen: true, projects: [], threads: [thread('one'), thread('two'), thread('three')] })
})

describe('what opens after a thread is marked done', () => {
  test('the next one in the sidebar, and from the last one the first', () => {
    expect(nextThread('one')?.id).toBe('two')
    expect(nextThread('three')?.id).toBe('one')
  })
  test('one that is done or gone is passed over; with none left there is nothing', () => {
    set({ threads: [thread('one'), thread('two', done)] })
    expect(nextThread('two')?.id).toBe('one')
    expect(nextThread('one')).toBeNull()
  })
  test('without the sidebar, the newest', () => {
    set({ sidebarOpen: false })
    expect(nextThread('one')?.id).toBe('three')
  })
})

test('a daemon that cannot mark threads done offers nothing, but takes a thread back', () => {
  expect(doneStep(thread('one'))).toBeNull()
  expect(doneStep(thread('one', done))).toBe('done')
  expect(doneStep(thread('one', { ...done, parent_thread_id: 'x' }))).toBeNull()
})
