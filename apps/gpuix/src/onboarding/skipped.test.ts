import { describe, expect, test } from 'bun:test'
import { groupSkipped } from './skipped.ts'

describe('skipped chats', () => {
  const skip = (project: string, title: string, detail = `${title} is in use.`) => ({ project, title, reason: 'in_use', detail })
  test('groups by project in first-seen order, keeping the daemon’s order inside', () => {
    const groups = groupSkipped([skip('ade', 'a'), skip('site', 'b'), skip('ade', 'c')])
    expect(groups.map((g) => g.project)).toEqual(['ade', 'site'])
    expect(groups[0]!.chats.map((c) => c.title)).toEqual(['a', 'c'])
    expect(groups[1]!.chats.map((c) => c.title)).toEqual(['b'])
  })
})
