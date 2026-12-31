import { expect, test } from 'bun:test'
import type { PullRequest, Thread } from '../../../../packages/kybern-client/src/types.ts'
import { agentPulls, orderAgents } from './agentPulls.ts'

const agent = (id: string, status: string, started_at: string, branch?: string, more: object = {}) => ({ id, title: id, status: 'idle', provider: { kind: 'codex', instance: 'default' }, delegation: { status, started_at, branch }, ...more }) as unknown as Thread
const pull = (number: number, head: string, state = 'OPEN') => ({ number, head, state, title: `PR ${number}` }) as PullRequest

test('agents that need an answer lead, then those at work, then the newest; a harness\'s own subagents are left out', () => {
  const agents = [
    agent('old', 'completed', '2026-12-31T08:00:00Z'), agent('new', 'completed', '2026-12-31T09:00:00Z'), agent('works', 'running', '2026-12-31T07:00:00Z'),
    agent('asks', 'running', '2026-12-31T06:00:00Z', undefined, { status: 'awaiting-approval' }), agent('own', 'running', '2026-12-31T10:00:00Z', undefined, { subagent: { status: 'running' } }),
  ]
  expect(orderAgents(agents).map((a) => a.id)).toEqual(['asks', 'works', 'new', 'old'])
})

test('an agent\'s pull request is the one of its branch, the open one when a branch had several', () => {
  const agents = [agent('a', 'completed', '', 'kybern/a'), agent('b', 'completed', '', 'kybern/b', { worktree: { branch: 'fix/cart' } }), agent('c', 'running', '')]
  const found = agentPulls(agents, [pull(12, 'kybern/a', 'CLOSED'), pull(9, 'kybern/a'), pull(14, 'fix/cart', 'MERGED'), pull(15, 'main')])
  expect([...found].map(([id, pr]) => [id, pr.number])).toEqual([['a', 9], ['b', 14]])
})
