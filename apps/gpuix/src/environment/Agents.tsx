// The agents a thread delegated to: what each is doing and the pull request its work became. A press opens the agent; the
// number opens the pull request.
import { useEffect, useState } from 'react'
import { childState } from '../../../../packages/kybern-client/src/delegations.ts'
import type { PullRequest, Thread } from '../../../../packages/kybern-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { MenuGroup, MenuLead, MenuText, PressRow } from '../kit/menuRow.tsx'
import { openThread } from '../nav/history.ts'
import { ownProjectId, requireThreadClient, type StateThread } from '../state.ts'
import { openTab } from '../tabs/open.ts'
import { useChildThreads } from '../transcript/store.ts'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import { agentPulls, orderAgents } from './agentPulls.ts'

/** The rows shown before "Show all": the dock's Agents pane has the rest. */
const SHOWN = 5

export function ThreadAgents({ thread, machineId, reload, onAll, divider }: { thread: Thread; machineId?: string; /** Bumped when a turn ends: a pull request may have been opened. */ reload: number; onAll: () => void; divider: React.ReactNode }) {
  const t = useTheme()
  const agents = orderAgents(useChildThreads(thread.id, true))
  const [pulls, setPulls] = useState<PullRequest[]>([])
  const done = agents.filter((agent) => agent.delegation!.completed_at).length
  const branches = agents.some((agent) => agent.delegation!.branch || agent.worktree?.branch)
  useEffect(() => {
    if (!branches) return
    let live = true
    // One list for all of them. Without GitHub the agents are still worth showing, so a failure says nothing here.
    try { void requireThreadClient(thread.id, machineId).call('github.pr.list', { project_id: ownProjectId(thread), state: 'all', limit: 100 }).then((list) => { if (live) setPulls(list.pull_requests) }, () => {}) } catch {}
    return () => { live = false }
  }, [thread.id, machineId, branches, done, reload])
  if (!agents.length) return null
  const byAgent = agentPulls(agents, pulls)
  return <>
    {divider}
    <MenuGroup>Agents</MenuGroup>
    {agents.slice(0, SHOWN).map((agent) => {
      const pull = byAgent.get(agent.id)
      const { phase, word } = childState(agent)
      const open = () => openThread(agent.id, (agent as StateThread).machineId)
      const state = pull ? (pull.state === 'MERGED' ? ' merged' : pull.state === 'CLOSED' ? ' closed' : pull.is_draft ? ' draft' : '') : ''
      // Two buttons side by side: the agent, and its pull request.
      return <div key={agent.id} style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
        <PressRow testId={`environment-agent-${agent.id}`} label={`${agent.title}, ${word}`} onPress={open} style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
          <MenuLead><ProviderMark kind={agent.provider.kind} size={14} quiet /></MenuLead>
          <MenuText>{agent.title}</MenuText>
          {phase !== 'done' && phase !== 'idle' && <Label color={phase === 'waiting' ? t.warning : phase === 'failed' ? t.red : t.textTertiary} size={12} lineHeight={16} style={{ flexShrink: 0 }}>{word}</Label>}
        </PressRow>
        {pull && <Button testId={`environment-agent-pr-${agent.id}`} size="sm" variant="ghost" style={{ marginRight: 2 }} label={`Open pull request ${pull.number}, ${pull.title}`} onClick={() => openTab(thread.id, { kind: 'pr', projectId: thread.project_id, number: pull.number, ...(pull.repo ? { repo: pull.repo } : {}) })}>{`#${pull.number}${state}`}</Button>}
      </div>
    })}
    {agents.length > SHOWN && <PressRow testId="environment-agents-all" onPress={onAll}><MenuLead>{null}</MenuLead><MenuText>{`Show all ${agents.length}`}</MenuText></PressRow>}
  </>
}
