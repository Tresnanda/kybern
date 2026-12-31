import { describe, expect, test } from 'bun:test'
import { FREE_CHAT_PROJECT_ID, type Project, type Thread } from '../../../../packages/kybern-client/src/types.ts'
import { DEFAULT_FILTER } from '../nav/store.ts'
import { buildBoringRows, openRow, plainStatus, SHELF } from './boring.ts'
import { rowHeight } from './motion.tsx'
import type { Row, SidebarInput } from './model.ts'

const project = (id: string) => ({ id, name: id, path: `/${id}`, is_git: false, brief_in_all_threads: false }) as unknown as Project
const thread = (id: string, project_id = 'a', patch = {}) => ({ id, title: id, project_id, status: 'idle', updated_at: '2026-12-20T00:00:00Z', last_seq: 1, provider: { kind: 'codex', instance: 'default' }, ...patch }) as unknown as Thread
const build = (threads: Thread[], patch: Partial<SidebarInput> = {}, nav: Partial<SidebarInput['nav']> = {}) => buildBoringRows({
  projects: [project('a'), project('b')], threads, selectedId: null, draft: null, collapsed: {}, showAll: {}, expanded: {}, now: 0, ...patch,
  nav: { children: {}, activity: {}, unread: {}, dismissed: {}, filter: DEFAULT_FILTER, attentionFilter: false, projectOrder: [], composerDrafts: {}, attentionDismissals: {}, ...nav },
})
const read = (rows: Row[]) => rows.map((row) => (row.kind === 'project' ? `[${row.project.id}]` : row.kind === 'thread' ? row.thread.id : row.kind === 'more' ? `more ${row.count}` : row.kind))
const many = (n: number, project_id = 'a') => Array.from({ length: n }, (_, i) => thread(`${project_id}${i + 1}`, project_id))

describe('the boring sidebar', () => {
  test('pinned threads stand on top, once, whichever project they are of', () => {
    expect(read(build([thread('p', 'b', { pinned: true }), thread('x'), thread('y', 'b')]))).toEqual(['p', 'label', '[a]', 'x', '[b]', 'y'])
  })

  test('a folder shows six threads, then the rest behind one row', () => {
    expect(read(build(many(8)))).toEqual(['label', '[a]', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'more 2', '[b]'])
    expect(read(build(many(8), { showAll: { a: true } })).slice(-3)).toEqual(['a8', 'more 0', '[b]'])
  })

  test('the open thread stays listed past the six and in a closed folder, which counts the others', () => {
    expect(read(build(many(8), { selectedId: 'a8' }))).toContain('a8')
    const closed = build(many(3), { selectedId: 'a2', collapsed: { a: true } }, { unread: { a1: true }, pending: { a3: { child: 'question' } } } as never)
    expect(read(closed)).toEqual(['label', '[a]', 'a2', '[b]'])
    expect(closed[1]).toMatchObject({ plain: { count: 2, tone: 'waiting' } })
  })

  test('older threads of every project share one shelf, with the ones still on the daemon', () => {
    const threads = [thread('x'), thread('old-a', 'a', { older_at: '2026-12-01T00:00:00Z' }), thread('old-b', 'b', { older_at: '2026-12-01T00:00:00Z' })]
    const closed = build(threads, { omitted: { b: 4 } })
    expect(read(closed)).toEqual(['label', '[a]', 'x', 'older'])
    expect(closed.at(-1)).toMatchObject({ count: 6 })
    expect(rowHeight(closed.at(-1)!)).toBe(42)
    expect(read(build(threads, { omitted: { b: 4 } }, { olderOpen: { [SHELF]: true } }))).toEqual(['label', '[a]', 'x', 'older', 'old-a', 'old-b', 'more 4'])
  })

  test('a project with only finished threads keeps no folder, unless a new thread is being written in it', () => {
    const threads = [thread('old', 'a', { older_at: '2026-12-01T00:00:00Z' })]
    expect(read(build(threads))).toEqual(['label', '[b]', 'older'])
    expect(read(build(threads, { draft: { projectId: 'a' } }))).toEqual(['label', '[a]', '[b]', 'older'])
  })

  test('agents have no row; the thread that started them is the open one', () => {
    const children = { c: thread('c', 'a', { parent_thread_id: 'x' }), d: thread('d', 'a', { parent_thread_id: 'c' }) }
    expect(read(build([thread('x')], { selectedId: 'd' }, { children }))).toEqual(['label', '[a]', 'x', '[b]'])
    expect(openRow('d', children)).toBe('x')
    expect(openRow('x', children)).toBe('x')
  })

  test('a filter lists its matches in open folders and leaves the shelf out', () => {
    const threads = [thread('x'), thread('busy', 'b', { status: 'running' }), thread('old', 'a', { older_at: '2026-12-01T00:00:00Z' })]
    expect(read(build(threads, { collapsed: { b: true } }, { filter: { ...DEFAULT_FILTER, threads: 'working' } }))).toEqual(['label', '[b]', 'busy'])
    expect(read(build([thread('x')], {}, { filter: { ...DEFAULT_FILTER, threads: 'working' } }))).toEqual(['label', 'message'])
  })

  test('chats without a project stay under Recents', () => {
    expect(read(build([thread('chat', FREE_CHAT_PROJECT_ID)]))).toEqual(['label', '[a]', '[b]', 'recents', 'chat'])
  })

  test('the word at a row’s end is what the thread wants, before what it does', () => {
    const word = (patch: object, activity?: 'working' | 'monitoring', unread = false, pending?: object) => plainStatus(thread('t', 'a', patch), activity, unread, pending as never)?.word ?? null
    expect(word({ status: 'running' }, 'working', true, { child: 'question' })).toBe('Needs input')
    expect(word({ status: 'awaiting-approval' }, undefined, false, { own: 'approval' })).toBe('Approval')
    expect(word({ status: 'running' })).toBe('Working')
    expect(word({ status: 'failed' }, undefined, true)).toBe('Failed')
    expect(word({}, undefined, true)).toBe('Done')
    expect(word({})).toBeNull()
  })
})
