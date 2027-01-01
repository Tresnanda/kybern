import { describe, expect, test } from 'bun:test'
import { matchRank, meansFreeChat, orderByUse, projectHints, searchProjects } from './projectSearch.ts'

const project = (name: string, path = `/home/sam/code/${name}`, id = name) => ({ id, name, path })
const names = (list: { name: string }[]) => list.map((item) => item.name)

test('used last first, then the never used ones by name', () => {
  const uses = new Map([['b', 10], ['d', 30]])
  expect(names(orderByUse(['c', 'b', 'a', 'd'].map((name) => project(name)), uses))).toEqual(['d', 'b', 'a', 'c'])
})

test('without a use noted, the newest thread decides, behind every used one', () => {
  const threads = [{ project_id: 'c', updated_at: '2026-12-30T10:00:00Z' }, { project_id: 'a', updated_at: '2026-12-29T10:00:00Z' }, { project_id: 'c', updated_at: '2026-12-01T10:00:00Z' }]
  expect(names(orderByUse(['a', 'b', 'c', 'd'].map((name) => project(name)), new Map([['d', 1]]), threads))).toEqual(['d', 'c', 'a', 'b'])
})

describe('search', () => {
  test('the start of the name, then of a word, then elsewhere in the name, then the path', () => {
    const list = [project('notes', '/home/sam/web/notes'), project('cobweb'), project('acme-web'), project('website')]
    expect(names(searchProjects(list, 'web'))).toEqual(['website', 'acme-web', 'cobweb', 'notes'])
  })
  test('equal matches keep the order of use', () => {
    expect(names(searchProjects([project('web-two'), project('web-one')], 'web'))).toEqual(['web-two', 'web-one'])
  })
  test('separators and capitals split words, and a typed space stands for either', () => {
    expect(matchRank(project('my-app'), 'my app')).toBe(0)
    expect(matchRank(project('MyApp'), 'app')).toBe(1)
    expect(matchRank(project('MyApp'), 'myapp')).toBe(0)
    expect(matchRank(project('my_app'), 'My-A')).toBe(0)
  })
  test('the home folder every path starts with is not a match', () => {
    expect(matchRank(project('docs', '/Users/sam/code/docs'), 'sam')).toBeNull()
    expect(matchRank(project('docs', 'C:\\Users\\sam\\work\\docs'), 'work\\d')).toBe(3)
  })
})

test('Free chat is found by its name and as no project', () => {
  for (const query of ['free', 'Free chat', 'no project', 'no-pro', 'chat']) expect(meansFreeChat(query)).toBe(true)
  for (const query of ['', 'f', 'project', 'freelance']) expect(meansFreeChat(query)).toBe(false)
})

describe('two projects of one name', () => {
  const none = () => undefined
  test('are told apart by their folder, and only they are', () => {
    const hints = projectHints([project('docs', '/a/code/docs', '1'), project('docs', '/a/work/docs', '2'), project('web')], none)
    expect([...hints]).toEqual([['1', 'code'], ['2', 'work']])
  })
  test('by their machine when the folders are called the same, else by more of the path', () => {
    const same = [project('docs', '/x/code/docs', '1'), project('docs', '/y/code/docs', '2')]
    expect([...projectHints(same, (id) => (id === '1' ? 'Laptop' : 'Studio PC')).values()]).toEqual(['Laptop', 'Studio PC'])
    expect([...projectHints(same, none).values()]).toEqual(['x/code', 'y/code'])
  })
})
