// The agents one thread has at work in sandboxes: the daemon's summary, read when the thread opens and followed by its
// notification, and the threads of those agents. Nothing is asked of a daemon without sandboxes.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { isDelegatedThread } from '../../../../packages/kybern-client/src/delegations.ts'
import { groupSandboxAgents, sandboxAgentsLine, sandboxAgentsPrice, sandboxAgentsRunning, sandboxAgentsStopped, type SandboxAgentsGroup } from '../../../../packages/kybern-client/src/sandboxAgents.ts'
import { SANDBOX_AGENTS_CHANGED_NOTIFICATION, SANDBOXES_FEATURE, type SandboxAgentsSummary, type Thread, type ThreadId } from '../../../../packages/kybern-client/src/types.ts'
import { useNav } from '../nav/store.ts'
import { toastProblem } from '../problems/toast.ts'
import { toast } from '../shell/toasts.tsx'
import { machineOfThreadId, requireThreadClient, threadClientOrNull, useThreadLive } from '../state.ts'

export interface SandboxAgents {
  summary: SandboxAgentsSummary
  line: string
  price: string | null
  groups: SandboxAgentsGroup<Thread>[]
}

/** `null` while none of the thread's agents work in a sandbox. */
export function useSandboxAgents(threadId: ThreadId | null): SandboxAgents | null {
  const live = useThreadLive(threadId)
  const [summary, setSummary] = useState<SandboxAgentsSummary | null>(null)
  useEffect(() => {
    if (!threadId || !live) return
    const client = threadClientOrNull(threadId)
    if (!client?.info?.features?.includes(SANDBOXES_FEATURE)) return
    let alive = true, told = false
    const off = client.onNotification(SANDBOX_AGENTS_CHANGED_NOTIFICATION, (params) => {
      const next = params as SandboxAgentsSummary
      if (!alive || next.thread_id !== threadId) return
      told = true
      setSummary(next)
    })
    // A notification that arrived first is newer than this answer.
    void client.call('sandboxes.agents.get', { thread_id: threadId }).then((next) => { if (alive && !told) setSummary(next) }, () => { /* The line isn't there; the next change brings it. */ })
    return () => { alive = false; off() }
  }, [threadId, live])
  const own = summary?.thread_id === threadId && sandboxAgentsRunning(summary) ? summary : null
  const known = useNav((s) => s.children)
  const [fetched, setFetched] = useState<Record<ThreadId, Thread>>({})
  // An agent of an agent may not be in the window's child set yet.
  const missing = own ? own.sandboxes.flatMap((box) => box.agents).filter((id) => !known[id] && !fetched[id]).join(' ') : ''
  useEffect(() => {
    const client = missing ? threadClientOrNull(threadId) : null
    if (!client) return
    let alive = true
    const machineId = threadId ? machineOfThreadId(threadId) : undefined
    for (const id of missing.split(' ')) {
      void client.call('threads.get', { thread_id: id, transcript_limit: 1, include_tool_output: false }).then(({ thread }) => {
        if (alive) setFetched((all) => ({ ...all, [id]: machineId ? { ...thread, machineId } : thread }))
      }, () => { /* It ended and was removed meanwhile. */ })
    }
    return () => { alive = false }
  }, [missing, threadId])
  return useMemo(() => {
    if (!own) return null
    const threads = new Map<ThreadId, Thread>(Object.entries(fetched))
    for (const thread of Object.values(known)) if (isDelegatedThread(thread)) threads.set(thread.id, thread)
    return { summary: own, line: sandboxAgentsLine(own), price: sandboxAgentsPrice(own), groups: groupSandboxAgents(own, threads) }
  }, [own, known, fetched])
}

/** Stops every agent the thread has in sandboxes. Their work is saved first, so there is nothing to confirm. */
export function useStopSandboxAgents(threadId: ThreadId): [busy: boolean, stop: () => void] {
  const [busy, setBusy] = useState(false)
  const stop = useCallback(() => {
    setBusy(true)
    void (async () => {
      try {
        const { stopped } = await requireThreadClient(threadId).call('sandboxes.agents.stop', { thread_id: threadId })
        if (stopped.length) { const said = sandboxAgentsStopped(stopped.length); toast.success(said.title, { description: said.body }) }
      } catch (error) { toastProblem(error, { action: 'stop the agents', retry: stop }) } finally { setBusy(false) }
    })()
  }, [threadId])
  return [busy, stop]
}
