import { describe, expect, test } from 'bun:test'
import { FREE_CHAT_PROJECT_ID, type Project, type Thread } from '../../../../packages/kybern-client/src/types.ts'
import { DEFAULT_FILTER } from '../nav/store.ts'
import type { Row, SidebarInput } from './model.ts'
import { rowHeight } from './motion.tsx'
import { buildListRows, OLDER_SHELF } from './oneList.ts'

const project = (id: string, created_at = '2026-01-01T00:00:00Z') => ({ id, name: id, path: `/${id}`, is_git: false, brief_in_all_threads: false, created_at }) as unknown as Project
/** `day` orders them: a later day is newer. */
const thread = (id: string, day: number, patch = {}) => ({ id, title: id, project_id: 'a', status: 'idle', updated_at: `2026-12-${String(day).padStart(2, '0')}T00:00:00Z`, created_at: '2026-12-01T00:00:00Z', last_seq: 1, provider: { kind: 'codex', instance: 'default' }, ...patch }) as unknown as Thread
const older = { older_at: '2026-12-10T00:00:00Z' }
const build = (threads: Thread[], patch: Partial<SidebarInput> = {}, nav: Partial<SidebarInput['nav']> = {}) => buildListRows({
  projects: [project('a'), project('b')], threads, selectedId: null, draft: null, collapsed: {}, showAll: {}, expanded: {}, now: 0, ...patch,
  nav: { children: {}, activity: {}, unread: {}, dismissed: {}, filter: DEFAULT_FILTER, attentionFilter: false, projectOrder: [], composerDrafts: {}, attentionDismissals: {}, ...nav },
})
const read = (rows: Row[]) => rows.slice(1).map((row) => (row.kind === 'thread' || row.kind === 'child' ? row.thread.id : row.kind === 'shelf' ? `${row.title} ${row.count}` : row.kind === 'more' ? `more ${row.count}` : row.kind))

describe('threads in one list', () => {
  test('every project’s threads together: pinned first, then the newest, chats too', () => {
    const threads = [thread('old', 11), thread('new', 20, { project_id: 'b' }), thread('chat', 15, { project_id: FREE_CHAT_PROJECT_ID }), thread('pin', 12, { pinned: true })]
    const rows = build(threads)
    expect(rows[0]).toMatchObject({ kind: 'label', text: 'Threads' })
    expect(read(rows)).toEqual(['pin', 'new', 'chat', 'old'])
  })

  test('threads at work stay in sight under the pinned ones, and keep their order whichever moved last', () => {
    const at = (id: string, day: number, made: string) => thread(id, day, { status: 'running', created_at: made })
    const rest = [thread('x', 28), thread('asks', 29, { status: 'awaiting-approval' }), thread('pinned', 11, { status: 'running', pinned: true })]
    expect(read(build([...rest, at('one', 20, '2026-12-05T00:00:00Z'), at('two', 19, '2026-12-06T00:00:00Z')]))).toEqual(['pinned', 'two', 'one', 'asks', 'x'])
    expect(read(build([...rest, at('one', 20, '2026-12-05T00:00:00Z'), at('two', 21, '2026-12-06T00:00:00Z')]))).toEqual(['pinned', 'two', 'one', 'asks', 'x'])
    expect(read(build([...rest, at('one', 20, '2026-12-05T00:00:00Z')], {}, { pending: { one: { child: 'question' } } } as never))).toEqual(['pinned', 'asks', 'x', 'one'])
  })

  test('done and inactive threads share one shelf with the ones still on the daemon', () => {
    const threads = [thread('x', 20), thread('o1', 9, older), thread('o2', 8, { ...older, project_id: 'b' })]
    expect(read(build(threads, { omitted: { b: 4 } }))).toEqual(['x', 'Done 6'])
    const failed = { ...older, done_at: older.older_at, status: 'failed', keep_out_of_older: true }
    expect(read(build([...threads, thread('d', 21, failed)]))).toEqual(['x', 'Done 3'])
    expect(read(build([...threads, thread('d', 21, { ...failed, done_at: null })]))).toEqual(['d', 'x', 'Done 2'])
    expect(read(build(threads, { omitted: { b: 4 } }, { olderOpen: { [OLDER_SHELF]: true } }))).toEqual(['x', 'Done 6', 'o1', 'o2', 'more 4'])
  })

  const agent = (id: string, parent: string) => thread(id, 20, { parent_thread_id: parent, status: 'running', delegation: { task_id: id, operation_id: id, parent_thread_id: parent, depth: 1, role: 'general', workspace: 'shared', status: 'running', started_at: '2026-12-20T00:00:00Z' } })

  test('the open thread stays listed under a closed Done', () => {
    const children = { c: agent('c', 'busy'), d: agent('d', 'c') }
    const threads = [thread('busy', 20, { status: 'running' }), thread('o', 9, older)]
    expect(read(build(threads, { selectedId: 'o' }))).toEqual(['busy', 'Done 1', 'o'])
    expect(read(build(threads, { selectedId: 'd' }, { children }))).toEqual(['busy', 'c', 'd', 'Done 1'])
  })

  test('agents hang under their thread, wherever it is listed, and never on their own', () => {
    const children = { c: agent('c', 'x'), e: agent('e', 'busy') }
    const rows = build([thread('x', 20), thread('busy', 19, { status: 'running' })], {}, { children })
    expect(read(rows)).toEqual(['busy', 'e', 'x', 'c'])
    expect(rows[2]).toMatchObject({ kind: 'child', depth: 1, last: true })
    expect(rowHeight(rows[2]!)).toBe(rowHeight(rows[1]!))
  })

  test('a filter lists every match together, by project too', () => {
    const threads = [thread('x', 20), thread('busy', 19, { status: 'running', project_id: 'b' }), thread('o', 9, { ...older, project_id: 'b' })]
    expect(read(build(threads, {}, { filter: { ...DEFAULT_FILTER, project: 'b' } }))).toEqual(['busy', 'o'])
    expect(build(threads, {}, { filter: { ...DEFAULT_FILTER, project: 'b' } })[2]).toMatchObject({ done: true })
    expect(read(build([thread('x', 20)], {}, { filter: { ...DEFAULT_FILTER, threads: 'working' } }))).toEqual(['message'])
  })

  test('every row names its project on a second line, with where it runs only when machines mix or it is elsewhere', () => {
    const at = (several: boolean, place: string, patch = {}) => build([thread('x', 20, patch)], { places: { several, of: () => place } })[1]!
    expect(at(false, 'here')).toMatchObject({ project: 'a', placed: false })
    expect(at(true, 'here')).toMatchObject({ project: 'a', placed: true })
    expect(at(false, 'sandbox:instabox')).toMatchObject({ project: 'a', placed: true })
    expect(at(false, 'here', { project_id: FREE_CHAT_PROJECT_ID })).toMatchObject({ project: 'No project' })
    expect(rowHeight(at(false, 'here'))).toBe(52)
  })
})
