import { afterEach, describe, expect, test } from 'bun:test'
import type { ApprovalRequest, Thread } from '../../../../packages/kybern-client/src/types.ts'
import { set } from '../state.ts'
import { answeredWith, mainThreadOf, requestWaits, setSurfacedForTest } from './surfaced.ts'

const main = { id: 'main', title: 'Fix login', provider: { kind: 'codex' } } as unknown as Thread
const agent = (id: string, parent: string) => ({ id, title: id, parent_thread_id: parent, provider: { kind: 'codex' }, delegation: { status: 'running' } }) as unknown as Thread
const ask = (id: string, thread_id: string, tool_name = 'Bash', input = {}) => ({ id, thread_id, turn_id: 't', tool_name, input, summary: id, suggestions: [], created_at: '2026-12-30T10:00:00Z' }) as unknown as ApprovalRequest

afterEach(() => { set({ threads: [] }); setSurfacedForTest([]) })

describe('requests of delegated agents', () => {
  test('an agent of an agent leads to the thread the person started', () => {
    set({ threads: [main] })
    setSurfacedForTest([ask('a', 'deep')], [agent('mid', 'main'), agent('deep', 'mid')])
    const found = mainThreadOf('deep') as { root: Thread; agent: Thread }
    expect([found.root.id, found.agent.id]).toEqual(['main', 'deep'])
    // The person's own thread is nobody's agent.
    expect(mainThreadOf('main')).toBeNull()
  })

  test('an answered request does not wait; one of a machine not read yet is not known', () => {
    setSurfacedForTest([ask('a', 'deep')])
    expect(requestWaits('a')).toBe(true)
    expect(requestWaits('gone')).toBe(false)
    expect(requestWaits('a', 'pc')).toBeUndefined()
  })

  test('allowing sandboxes for a project settles the same card of its other agents', () => {
    const boat = { project_id: 'p', service: 'boat' }
    setSurfacedForTest([ask('a', 'x', 'kybern_sandbox_agents', boat), ask('b', 'y', 'kybern_sandbox_agents', boat), ask('c', 'z')])
    expect(answeredWith('a', { decision: 'allow_always' })).toEqual(['b'])
    expect(answeredWith('a', { decision: 'allow_once' })).toEqual([])
  })
})
