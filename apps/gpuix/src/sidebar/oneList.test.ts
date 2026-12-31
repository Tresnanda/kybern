import { describe, expect, test } from 'bun:test'
import { FREE_CHAT_PROJECT_ID, type Project, type Thread } from '../../../../packages/kybern-client/src/types.ts'
import { DEFAULT_FILTER } from '../nav/store.ts'
import type { Row, SidebarInput } from './model.ts'
import { rowHeight } from './motion.tsx'
import { buildListRows, OLDER_SHELF, WORKING_SHELF } from './oneList.ts'

const project = (id: string, created_at = '2026-01-01T00:00:00Z') => ({ id, name: id, path: `/${id}`, is_git: false, brief_in_all_threads: false, created_at }) as unknown as Project
/** `day` orders them: a later day is newer. */
const thread = (id: string, day: number, patch = {}) => ({ id, title: id, project_id: 'a', status: 'idle', updated_at: `2026-12-${String(day).padStart(2, '0')}T00:00:00Z`, last_seq: 1, provider: { kind: 'codex', instance: 'default' }, ...patch }) as unknown as Thread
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

  test('a thread at work waits in its shelf until it wants the reader', () => {
    const busy = [thread('x', 12), thread('busy', 20, { status: 'running' }), thread('asks', 19, { status: 'awaiting-approval' }), thread('pinned', 11, { status: 'running', pinned: true })]
    expect(read(build(busy))).toEqual(['pinned', 'asks', 'x', 'Working 1'])
    expect(read(build(busy, {}, { pending: { busy: { child: 'question' } } } as never))).toEqual(['pinned', 'busy', 'asks', 'x'])
    expect(read(build(busy, {}, { olderOpen: { [WORKING_SHELF]: true } }))).toEqual(['pinned', 'asks', 'x', 'Working 1', 'busy'])
  })

  test('older threads share one shelf with the ones still on the daemon', () => {
    const threads = [thread('x', 20), thread('o1', 9, older), thread('o2', 8, { ...older, project_id: 'b' })]
    expect(read(build(threads, { omitted: { b: 4 } }))).toEqual(['x', 'Older 6'])
    expect(read(build(threads, { omitted: { b: 4 } }, { olderOpen: { [OLDER_SHELF]: true } }))).toEqual(['x', 'Older 6', 'o1', 'o2', 'more 4'])
  })

  const agent = (id: string, parent: string) => thread(id, 20, { parent_thread_id: parent, status: 'running', delegation: { task_id: id, operation_id: id, parent_thread_id: parent, depth: 1, role: 'general', workspace: 'shared', status: 'running', started_at: '2026-12-20T00:00:00Z' } })

  test('the open thread stays listed under a closed shelf, also while one of its agents is open', () => {
    const children = { c: agent('c', 'busy'), d: agent('d', 'c') }
    const threads = [thread('busy', 20, { status: 'running' }), thread('o', 9, older)]
    expect(read(build(threads, { selectedId: 'o' }))).toEqual(['Working 1', 'Older 1', 'o'])
    expect(read(build(threads, { selectedId: 'd' }, { children }))).toEqual(['Working 1', 'busy', 'c', 'd', 'Older 1'])
  })

  test('agents hang under their thread, wherever it is listed, and never on their own', () => {
    const children = { c: agent('c', 'x'), e: agent('e', 'busy') }
    const rows = build([thread('x', 20), thread('busy', 19, { status: 'running' })], {}, { children })
    expect(read(rows)).toEqual(['x', 'c', 'Working 1'])
    expect(rows[2]).toMatchObject({ kind: 'child', depth: 1, last: true })
  })

  test('a filter lists every match together, by project too', () => {
    const threads = [thread('x', 20), thread('busy', 19, { status: 'running', project_id: 'b' }), thread('o', 9, { ...older, project_id: 'b' })]
    expect(read(build(threads, {}, { filter: { ...DEFAULT_FILTER, project: 'b' } }))).toEqual(['busy', 'o'])
    expect(read(build([thread('x', 20)], {}, { filter: { ...DEFAULT_FILTER, threads: 'working' } }))).toEqual(['message'])
  })

  test('every row names its project on a second line, with where it runs only when machines mix or it is elsewhere', () => {
    const at = (several: boolean, place: string, patch = {}) => build([thread('x', 20, patch)], { places: { several, of: () => place } })[1]!
    expect(at(false, 'here')).toMatchObject({ project: 'a', placed: false })
    expect(at(true, 'here')).toMatchObject({ project: 'a', placed: true })
    expect(at(false, 'sandbox:instabox')).toMatchObject({ project: 'a', placed: true })
    expect(at(false, 'here', { project_id: FREE_CHAT_PROJECT_ID })).toMatchObject({ project: 'No project' })
    expect(rowHeight(at(false, 'here'))).toBe(46)
  })
})
