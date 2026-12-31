import { childState } from '../../../../packages/kybern-client/src/delegations.ts'
import type { PullRequest, Thread } from '../../../../packages/kybern-client/src/types.ts'

/** The agents a thread delegated to (not a harness's own subagents): the ones that need an answer, then those at work, then the newest. */
export function orderAgents(children: readonly Thread[]): Thread[] {
  const rank = (thread: Thread) => { const { phase } = childState(thread); return phase === 'waiting' ? 0 : phase === 'working' ? 1 : 2 }
  return children.filter((child) => child.delegation && !child.subagent)
    .sort((a, b) => rank(a) - rank(b) || b.delegation!.started_at.localeCompare(a.delegation!.started_at))
}

/** Each agent's pull request, found by the branch it works on. An open one wins over an older one of the same branch. */
export function agentPulls(agents: readonly Thread[], pulls: readonly PullRequest[]): Map<string, PullRequest> {
  const found = new Map<string, PullRequest>()
  for (const agent of agents) {
    const branches = [agent.worktree?.branch, agent.delegation?.branch].filter((branch): branch is string => !!branch)
    const own = pulls.filter((pull) => branches.includes(pull.head)).sort((a, b) => Number(b.state === 'OPEN') - Number(a.state === 'OPEN') || b.number - a.number)
    if (own[0]) found.set(agent.id, own[0])
  }
  return found
}
