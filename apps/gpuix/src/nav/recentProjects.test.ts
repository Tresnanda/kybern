import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { FREE_CHAT_PROJECT_ID, type Project, type Space, type Thread } from '../../../../packages/kybern-client/src/types.ts'
import { getData } from '../composer/store.ts'
import { setSpacesState } from '../spaces/store.ts'
import { getState, set } from '../state.ts'
import { goPage, newFreeChat, newThread, startNavHistory } from './history.ts'
import { listedUses, noteThreadUse } from './recentProjects.ts'
import { getNav, setNav } from './store.ts'

const project = (id: string, space_id: string) => ({ id, name: id, path: `/${id}`, space_id }) as unknown as Project
const thread = (id: string, project_id: string, hour: number) =>
  ({ id, title: id, project_id, status: 'idle', pinned: false, updated_at: `2026-12-20T${String(hour).padStart(2, '0')}:00:00Z`, last_seq: 1, provider: { kind: 'codex', instance: 'default' } }) as unknown as Thread
const open = (id: string) => set({ selectedId: id, draft: {} })
const drafted = () => ({ selected: getState().selectedId, project: getState().draft.projectId })

startNavHistory()

let status: ReturnType<typeof getState>['status']
beforeEach(() => {
  status = getState().status
  setSpacesState({ supported: true, spaces: ['s1', 's2'].map((id) => ({ id, name: id })) as unknown as Space[] })
  setNav({ page: 'home', settingsOpen: false, spaceId: 's1', projectOrder: [], projectUses: {}, children: {} })
  set({
    status: 'open', listsLoaded: true, selectedId: null, draft: {},
    projects: [project('a', 's1'), project('b', 's1'), project('c', 's1'), project('other', 's2')],
    threads: [thread('in-a', 'a', 1), thread('in-b', 'b', 2), thread('in-other', 'other', 9), thread('chat', FREE_CHAT_PROJECT_ID, 10)],
  })
})
afterEach(() => set({ status, selectedId: null, projects: [], threads: [] }))

describe('a new chat starts in', () => {
  test('the project of the thread opened last, whatever agents do in others', () => {
    open('in-b'); open('in-a')
    set({ threads: getState().threads.map((item) => (item.id === 'in-b' ? { ...item, updated_at: '2026-12-31T00:00:00Z' } : item)) })
    newThread()
    expect(drafted()).toEqual({ selected: null, project: 'a' })
  })
  test('that project again after a free chat was read', () => {
    open('in-a'); open('chat')
    newThread()
    expect(drafted().project).toBe('a')
  })
  test('the active space only', () => {
    open('in-b')
    setNav({ projectUses: { ...getNav().projectUses, other: Date.now() + 1000 } })
    newThread()
    expect(drafted().project).toBe('b')
  })
  test('the project with the newest thread when none was opened, then the first one', () => {
    newThread()
    expect(drafted().project).toBe('b')
    set({ threads: [], draft: {} })
    setNav({ projectOrder: ['c'] })
    newThread()
    expect(drafted().project).toBe('c')
  })
  test('no project in a space without any', () => {
    set({ projects: [] })
    newThread()
    expect(drafted().project).toBeUndefined()
    expect(getData().draft.projectId).toBeNull()
  })
})

test('Home on Home starts one too, and a chosen free chat stays free', () => {
  open('in-a')
  newFreeChat()
  expect(getData().draft.projectId).toBeNull()
  goPage('home')
  expect(drafted().project).toBe('a')
})

test('a use waits for a thread whose project is not known yet', () => {
  open('late')
  expect(noteThreadUse('late')).toBe(false)
  set({ threads: [...getState().threads, thread('late', 'c', 3)] })
  newThread()
  expect(drafted().project).toBe('c')
})

test('a use follows a project to the copy it is listed under', () => {
  const copies = (id: string) => (['here', 'there'].includes(id) ? ['here', 'there'] : [])
  expect([...listedUses({ there: 20, here: 10, gone: 30 }, new Set(['here', 'x']), copies)]).toEqual([['here', 20]])
  expect([...listedUses({ here: 10 }, new Set(['there']), copies)]).toEqual([['there', 10]])
})
