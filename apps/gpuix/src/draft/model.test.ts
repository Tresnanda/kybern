import { describe, expect, test } from 'bun:test'
import type { TaskItem, TaskRun, Thread } from '../../../../packages/kybern-client/src/types.ts'
import { continueMeta, continueThreads, movePickup, upNextTasks } from './model.ts'
import { attachedTaskId, clearAttachedTask, toggleAttachedTask } from './store.ts'

const thread = (id: string, over: Partial<Thread> = {}): Thread => ({
  id, project_id: 'p1', title: id, provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'supervised', status: 'idle',
  cwd: '/', pinned: false, created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z', last_seq: 0, ...over,
} as Thread)

const task = (id: string, over: Partial<TaskItem> = {}): TaskItem => ({
  id, key: id.toUpperCase(), scope: 'project', project_id: 'p1', title: id, body: '', status: 'todo', priority: 0, rank: 0,
  note_ids: [], runs: [], revision: 1, created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z', status_changed_at: '2026-10-01T00:00:00Z', ...over,
} as TaskItem)

describe('Continue', () => {
  test('the project’s three latest threads, newest first', () => {
    const list = ['a', 'b', 'c', 'd'].map((id, i) => thread(id, { updated_at: `2026-10-0${i + 1}T00:00:00Z` }))
    expect(continueThreads(list, 'p1').map((th) => th.id)).toEqual(['d', 'c', 'b'])
  })
  test('leaves out other projects, subagents, delegated children, archived and the open thread', () => {
    const list = [
      thread('other', { project_id: 'p2' }),
      thread('sub', { subagent: { provider_task_id: 'x' } as never }),
      thread('child', { parent_thread_id: 'a' }),
      thread('delegated', { delegation: {} as never }),
      thread('archived', { status: 'archived' }),
      thread('open'),
      thread('kept'),
    ]
    expect(continueThreads(list, 'p1', 'open').map((th) => th.id)).toEqual(['kept'])
  })
})

describe('Up next', () => {
  const run = (state: TaskRun['state']) => ({ number: 1, state, thread_id: 't' }) as TaskRun
  test('to-do and inbox tasks of the project with no live run', () => {
    const list = [
      task('todo'),
      task('inbox', { status: 'inbox' }),
      task('running', { status: 'running' }),
      task('review', { status: 'needs_review' }),
      task('done', { status: 'done' }),
      task('live', { runs: [run('running')] }),
      task('waiting', { runs: [run('waiting')] }),
      task('finished-run', { runs: [run('finished' as TaskRun['state'])] }),
      task('global', { scope: 'global', project_id: null }),
      task('elsewhere', { project_id: 'p2' }),
    ]
    expect(upNextTasks(list, 'p1', 10).map((t) => t.id).sort()).toEqual(['finished-run', 'inbox', 'todo'])
  })
  test('urgent → high → medium → low → none, then to-do before inbox, then rank, then the latest edit', () => {
    const list = [
      task('none', { priority: 0 }),
      task('low', { priority: 4 }),
      task('urgent', { priority: 1 }),
      task('high-inbox', { priority: 2, status: 'inbox' }),
      task('high-todo-late', { priority: 2, rank: 2 }),
      task('high-todo-old', { priority: 2, rank: 1, updated_at: '2026-09-01T00:00:00Z' }),
      task('high-todo-new', { priority: 2, rank: 1, updated_at: '2026-10-09T00:00:00Z' }),
    ]
    expect(upNextTasks(list, 'p1', 10).map((t) => t.id)).toEqual(['urgent', 'high-todo-new', 'high-todo-old', 'high-todo-late', 'high-inbox', 'low', 'none'])
    expect(upNextTasks(list, 'p1')).toHaveLength(3)
  })
})

describe('the attached task', () => {
  test('one task per pane', () => {
    toggleAttachedTask('pane-1', 'a')
    toggleAttachedTask('pane-1', 'b')
    toggleAttachedTask('pane-2', 'c')
    expect(attachedTaskId('pane-1')).toBe('b')
    expect(attachedTaskId('pane-2')).toBe('c')
    toggleAttachedTask('pane-1', 'b')
    expect(attachedTaskId('pane-1')).toBeNull()
    clearAttachedTask('pane-2')
    expect(attachedTaskId('pane-2')).toBeNull()
  })
})

describe('Continue meta', () => {
  const now = Date.parse('2026-10-23T15:00:00')
  const at = (iso: string) => thread('a', { updated_at: new Date(iso).toISOString() })
  test('then how long ago', () => {
    expect(continueMeta(at('2026-10-23T14:59:40'), now).text).toBe('Now')
    expect(continueMeta(at('2026-10-23T14:48:00'), now).text).toBe('12m')
    expect(continueMeta(at('2026-10-23T13:00:00'), now).text).toBe('2h')
    expect(continueMeta(at('2026-10-22T20:00:00'), now).text).toBe('Yesterday')
    expect(continueMeta(at('2026-10-19T12:00:00'), now, 'en-US').text).toBe('Mon')
    expect(continueMeta(at('2026-10-03T12:00:00'), now, 'en-US').text).toBe('Oct 3')
  })
})

describe('keyboard in the pick-up', () => {
  test('↑ ↓ within a group; ↑ from the first row leaves', () => {
    expect(movePickup({ group: 0, row: 1 }, 'up', [3, 3])).toEqual({ group: 0, row: 0 })
    expect(movePickup({ group: 0, row: 0 }, 'up', [3, 3])).toBeNull()
    expect(movePickup({ group: 0, row: 2 }, 'down', [3, 3])).toEqual({ group: 0, row: 2 })
  })
  test('← → keep the row index, clamped to the other group', () => {
    expect(movePickup({ group: 0, row: 2 }, 'right', [3, 1])).toEqual({ group: 1, row: 0 })
    expect(movePickup({ group: 1, row: 0 }, 'left', [3, 1])).toEqual({ group: 0, row: 0 })
    expect(movePickup({ group: 0, row: 1 }, 'right', [3, 0])).toEqual({ group: 0, row: 1 })
  })
})
