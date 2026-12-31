import { expect, test } from 'bun:test'
import type { OutboxItem } from '../../../../packages/kybern-client/src/types.ts'
import { pendingMove } from './waiting.ts'

const item = (id: string, minute: number, state: string, thread = 't', kind = 'move') => ({ id, kind, state, target: 'fedora', payload: { source_thread_id: thread }, created_at: `2026-12-31T10:0${minute}:00Z` }) as unknown as OutboxItem

test('the newest move of the thread decides', () => {
  expect(pendingMove([item('a', 1, 'failed'), item('b', 2, 'queued')], 't')?.id).toBe('b')
  // One that failed before a later one arrived says nothing any more.
  expect(pendingMove([item('a', 1, 'failed'), item('b', 2, 'delivered')], 't')).toBeNull()
  expect(pendingMove([item('a', 1, 'failed'), item('b', 2, 'cancelled')], 't')).toBeNull()
  expect(pendingMove([item('a', 1, 'failed')], 't')?.state).toBe('failed')
  expect(pendingMove([item('a', 1, 'queued', 'other'), item('b', 2, 'queued', 't', 'fork')], 't')).toBeNull()
})
