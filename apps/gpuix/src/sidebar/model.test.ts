import { describe, expect, test } from 'bun:test'
import { FREE_CHAT_PROJECT_ID, type Project, type Thread } from '../../../../packages/kybern-client/src/types.ts'
import { DEFAULT_FILTER } from '../nav/store.ts'
import { buildRows, dismissedChildren, type Row } from './model.ts'
import { rowHeight } from './motion.tsx'

const delegated = (id: string, status: 'running' | 'completed'): Thread => ({
  id, title: id, status: status === 'running' ? 'running' : 'idle', parent_thread_id: 'parent',
  delegation: { task_id: id, operation_id: id, parent_thread_id: 'parent', depth: 1, role: 'general', workspace: 'shared', status, started_at: '2026-10-20T00:00:00Z' },
} as unknown as Thread)

test('a child that finished, left and was re-woken by a message is listed again', () => {
  const nav = { dismissed: { a: true, b: true, gone: true } as Record<string, true>, children: { a: delegated('a', 'running'), b: delegated('b', 'completed') } }
  expect([...dismissedChildren(nav)].sort()).toEqual(['b', 'gone'])
})

test('the child being viewed stays listed after it was dismissed here, a remote one too', () => {
  const remote = { ...delegated('r', 'completed'), machineId: 'vps' } as unknown as Thread
  const nav = { dismissed: { r: true } as Record<string, true>, children: { r: remote } }
  expect([...dismissedChildren(nav)]).toEqual(['r'])
  expect([...dismissedChildren(nav, 'r')]).toEqual([])
})

describe('where a thread runs, under its title', () => {
  const project = { id: 'p', name: 'p', path: '/p', is_git: false, brief_in_all_threads: false } as unknown as Project
  const thread = (id: string, at: string, patch = {}) => ({ id, title: id, project_id: 'p', status: 'idle', updated_at: '2026-10-20T00:00:00Z', last_seq: 1, provider: { kind: 'codex', instance: 'default' }, at, ...patch }) as unknown as Thread
  const child = (id: string, at: string) => ({ ...delegated(id, 'running'), project_id: 'p', updated_at: '2026-10-20T00:00:00Z', last_seq: 1, provider: { kind: 'codex', instance: 'default' }, at }) as unknown as Thread
  const placed = (several: boolean, threads: Thread[], children: Thread[] = []) => {
    const nav = { children: Object.fromEntries(children.map((c) => [c.id, c])), activity: {}, unread: {}, dismissed: {}, filter: DEFAULT_FILTER, attentionFilter: false, projectOrder: [], composerDrafts: {}, attentionDismissals: {} }
    const rows = buildRows({ projects: [project], threads, selectedId: null, draft: null, collapsed: {}, showAll: {}, expanded: {}, nav, now: Date.parse('2026-10-20T00:00:00Z'), places: { several, of: (t) => (t as unknown as { at: string }).at } })
    return Object.fromEntries(rows.flatMap((row) => (row.kind === 'thread' || row.kind === 'child' ? [[row.key, rowHeight(row)]] : [])))
  }

  test('every thread says it in a list of several machines, only a sandbox’s with one', () => {
    expect(placed(true, [thread('a', 'here'), thread('b', 'fedora')])).toEqual({ a: 52, b: 52 })
    expect(placed(false, [thread('a', 'here'), thread('b', 'sandbox:instabox')])).toEqual({ a: 30, b: 52 })
  })

  test('an agent says it as any thread does', () => {
    expect(placed(true, [thread('parent', 'fedora')], [child('same', 'fedora'), child('away', 'here')])).toEqual({ parent: 52, same: 52, away: 52 })
    expect(placed(false, [thread('parent', 'here')], [child('same', 'here'), child('away', 'sandbox:instabox')])).toEqual({ parent: 30, same: 30, away: 52 })
  })
})

describe('buildRows in a space', () => {
  const project = (id: string, space_id: string | null) => ({ id, name: id, path: `/${id}`, is_git: false, brief_in_all_threads: false, space_id }) as unknown as Project
  const thread = (id: string, project_id: string) => ({ id, title: id, project_id, status: 'idle', updated_at: '2026-10-20T00:00:00Z', last_seq: 1, provider: { kind: 'claude-code', instance: 'default' } }) as unknown as Thread
  const nav = { children: {}, activity: {}, unread: {}, dismissed: {}, filter: DEFAULT_FILTER, attentionFilter: false, projectOrder: [] as string[], composerDrafts: {}, attentionDismissals: {} }
  const projects = [project('a', 's1'), project('b', 's2'), project('c', 's1')]
  const threads = [thread('ta', 'a'), thread('tb', 'b'), thread('chat', FREE_CHAT_PROJECT_ID)]
  const input = (spaceId: string | null, projectOrder: string[] = [], count = 2) => ({
    projects, threads, selectedId: null, draft: null, collapsed: {}, showAll: {}, expanded: {}, nav: { ...nav, projectOrder }, now: 0,
    space: { id: spaceId, name: spaceId && count >= 2 ? `space ${spaceId}` : null, count },
  })
  const kinds = (rows: Row[]) => rows.map((row) => (row.kind === 'project' ? `project:${row.project.id}` : row.kind === 'thread' ? `thread:${row.thread.id}` : row.kind))

  test('holds only its projects and their threads, and keeps Recents', () => {
    const rows = buildRows(input('s1'))
    expect(kinds(rows)).toEqual(['label', 'project:a', 'create-coordinator', 'thread:ta', 'project:c', 'create-coordinator', 'no-threads', 'recents', 'thread:chat'])
  })

  test('the label names the space only with two or more', () => {
    expect(buildRows(input('s1'))[0]).toMatchObject({ kind: 'label', text: 'space s1' })
    expect(buildRows(input('s1', [], 1))[0]).toEqual({ kind: 'label', key: '__projects' })
    expect(buildRows(input(null))[0]).toEqual({ kind: 'label', key: '__projects' })
  })

  test('the reader’s order applies within the space', () => {
    const rows = buildRows(input('s1', ['c', 'b', 'a']))
    expect(kinds(rows).filter((k) => k.startsWith('project:'))).toEqual(['project:c', 'project:a'])
  })

  test('a space without projects shows the empty row; with no spaces it keeps the old message', () => {
    expect(buildRows(input('s3')).map((row) => row.kind)).toEqual(['label', 'empty-space', 'recents', 'thread'])
    expect(buildRows(input('s3'))[1]).toMatchObject({ kind: 'empty-space', onlySpace: false })
    expect(buildRows(input('s3', [], 1))[1]).toMatchObject({ kind: 'empty-space', onlySpace: true })
    expect(buildRows({ ...input(null), projects: [] })[1]).toMatchObject({ kind: 'message' })
  })

  test('without a space every project shows', () => {
    expect(kinds(buildRows(input(null))).filter((k) => k.startsWith('project:'))).toEqual(['project:a', 'project:b', 'project:c'])
  })
})

describe('"Show more" with a bounded list (#248)', () => {
  const project = { id: 'p', name: 'p', path: '/p', is_git: false, brief_in_all_threads: false, space_id: null } as unknown as Project
  const thread = (i: number) => ({ id: `t${i}`, title: `t${i}`, project_id: 'p', status: 'idle', updated_at: `2026-10-${String(28 - i).padStart(2, '0')}T00:00:00Z`, last_seq: 1, provider: { kind: 'claude-code', instance: 'default' } }) as unknown as Thread
  const nav = { children: {}, activity: {}, unread: {}, dismissed: {}, filter: DEFAULT_FILTER, attentionFilter: false, projectOrder: [] as string[], composerDrafts: {}, attentionDismissals: {} }
  const more = (count: number, omitted: Record<string, number>, showAll = false) => {
    const rows = buildRows({ projects: [project], threads: Array.from({ length: count }, (_, i) => thread(i)), selectedId: null, draft: null, collapsed: {}, showAll: { p: showAll }, omitted, expanded: {}, nav, now: 0 })
    return rows.find((row) => row.kind === 'more') as Extract<Row, { kind: 'more' }> | undefined
  }

  test('counts the rows the daemon left out', () => {
    expect(more(12, {})).toMatchObject({ count: 4, showAll: false })
    expect(more(12, { p: 30 })).toMatchObject({ count: 34, showAll: false })
    // Fewer listed rows than the panel shows, but more on the daemon: the row is still offered.
    expect(more(3, { p: 5 })).toMatchObject({ count: 5, showAll: false })
  })

  test('once opened it offers the rows still on the daemon, then "Show less"', () => {
    expect(more(12, { p: 30 }, true)).toMatchObject({ count: 30, showAll: false })
    expect(more(12, {}, true)).toMatchObject({ count: 4, showAll: true })
  })
})

describe('the Done group and the Archived row', () => {
  const project = { id: 'p', name: 'p', path: '/p', is_git: false, brief_in_all_threads: false } as unknown as Project
  const thread = (id: string, extra: Partial<Thread> = {}) => ({ id, title: id, project_id: 'p', status: 'idle', pinned: false, updated_at: '2026-10-20T00:00:00Z', last_seq: 1, provider: { kind: 'claude-code', instance: 'default' }, ...extra }) as unknown as Thread
  const old = (id: string, extra: Partial<Thread> = {}) => thread(id, { older_at: '2026-11-01T00:00:00Z', ...extra })
  const nav = { children: {}, activity: {}, unread: {} as Record<string, true>, dismissed: {}, filter: DEFAULT_FILTER, attentionFilter: false, projectOrder: [] as string[], composerDrafts: {}, attentionDismissals: {} }
  const input = (threads: Thread[], extra: Partial<Parameters<typeof buildRows>[0]> = {}) =>
    ({ projects: [project], threads, selectedId: null, draft: null, collapsed: {}, showAll: {}, expanded: {}, nav, now: 0, ...extra }) as Parameters<typeof buildRows>[0]
  const keys = (rows: Row[]) => rows.filter((row) => row.kind !== 'label' && row.kind !== 'project' && row.kind !== 'create-coordinator').map((row) => row.key)

  test('inactive threads wait in a collapsed Done group below the rest', () => {
    expect(keys(buildRows(input([thread('a'), old('b'), thread('c'), old('d')])))).toEqual(['a', 'c', 'p:older'])
    expect(buildRows(input([old('b')])).find((row) => row.kind === 'older')).toMatchObject({ open: false })
  })

  test('opening it lists them, and the project remembers', () => {
    const rows = buildRows(input([thread('a'), old('b'), old('d')], { nav: { ...nav, olderOpen: { p: true } } }))
    expect(keys(rows)).toEqual(['a', 'p:older', 'b', 'd'])
    expect(rows.find((row) => row.kind === 'older')).toMatchObject({ open: true })
  })

  test('chats without a project have a Done group of their own', () => {
    const chats = [thread('a', { project_id: FREE_CHAT_PROJECT_ID }), old('b', { project_id: FREE_CHAT_PROJECT_ID, done_at: '2026-11-01T00:00:00Z' })]
    expect(keys(buildRows(input(chats)))).toEqual(['p:empty', '__recents', 'a', '__recents:older'])
    expect(keys(buildRows(input(chats, { nav: { ...nav, olderOpen: { [FREE_CHAT_PROJECT_ID]: true } } })))).toEqual(['p:empty', '__recents', 'a', '__recents:older', 'b'])
  })

  test('an unread thread stays in the main list until it is read', () => {
    expect(keys(buildRows(input([old('b')], { nav: { ...nav, unread: { b: true } } })))).toEqual(['b'])
  })

  test('the rows the daemon left out load from the Done group when there is one', () => {
    const rows = buildRows(input([thread('a'), old('b')], { omitted: { p: 30 }, nav: { ...nav, olderOpen: { p: true } } }))
    expect(keys(rows)).toEqual(['a', 'p:older', 'b', 'p:older-more'])
    expect(rows.find((row) => row.key === 'p:older-more')).toMatchObject({ kind: 'more', count: 30, older: true })
    expect(keys(buildRows(input([thread('a')], { omitted: { p: 30 } })))).toEqual(['a', 'p:more'])
  })

  test('a filter lists every match together', () => {
    const rows = buildRows(input([thread('a', { pinned: true }), old('b', { pinned: false })], { nav: { ...nav, filter: { threads: 'all', agent: 'claude-code' } } }))
    expect(rows.some((row) => row.kind === 'older')).toBe(false)
  })

  test('a project with archived threads ends with its Archived row', () => {
    expect(keys(buildRows(input([thread('a'), old('b')], { archivedCounts: { p: 2 } })))).toEqual(['a', 'p:older', 'p:archived'])
    expect(keys(buildRows(input([], { archivedCounts: { p: 1 } })))).toEqual(['p:empty', 'p:archived'])
    expect(keys(buildRows(input([thread('a')], { archivedCounts: {} })))).toEqual(['a'])
  })
})

describe('a copy of a project whose folder is gone on another machine', () => {
  const project = { id: 'p', name: 'p', path: '/p', is_git: false, brief_in_all_threads: false, space_id: null } as unknown as Project
  const nav = { children: {}, activity: {}, unread: {}, dismissed: {}, filter: DEFAULT_FILTER, attentionFilter: false, projectOrder: [] as string[], composerDrafts: {}, attentionDismissals: {} }
  const copy = { machineId: 'vps', projectId: 'p-vps' }
  const rows = (collapsed: Record<string, boolean>) =>
    buildRows({ projects: [project], threads: [], selectedId: null, draft: null, collapsed, showAll: {}, expanded: {}, nav, now: 0, goneCopies: (id) => (id === 'p' ? [copy] : []) })

  test('is a line under the open project, before Create coordinator', () => {
    const kinds = rows({}).map((row) => row.kind)
    expect(kinds).toEqual(['label', 'project', 'gone-copy', 'create-coordinator', 'no-threads'])
    expect(rows({}).find((row) => row.kind === 'gone-copy')).toMatchObject({ key: 'p:gone:vps', copy })
  })

  test('is hidden with the project collapsed', () => {
    expect(rows({ p: true }).some((row) => row.kind === 'gone-copy')).toBe(false)
  })
})
