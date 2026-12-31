// The pull request of each thread in the one-list sidebar, found by the branch it works on: one `github.pr.list` per project that
// has such a thread, read again after five minutes in a visible window. Without GitHub the rows just don't name one.
import { useEffect, useMemo, useState } from 'react'
import { mapWithConcurrency } from '@/lib/workload'
import type { PullRequest, Thread } from '../../../../packages/kybern-client/src/types.ts'
import { agentPulls } from '../environment/agentPulls.ts'
import { onWindowVisibility } from '../native/visibility.ts'
import { prCall } from '../pulls/client.ts'

const FRESH_MS = 5 * 60_000
const read = new Map<string, { at: number; pulls: PullRequest[] }>()

const NONE = new Map<string, PullRequest>()
export function useListPulls(threads: readonly Thread[], enabled: boolean): Map<string, PullRequest> {
  const [revision, setRevision] = useState(0)
  const working = enabled ? threads.filter((thread) => thread.worktree?.branch) : []
  const projects = [...new Set(working.map((thread) => thread.project_id))].sort().join('\n')
  // A new branch may mean a new pull request.
  const branches = working.map((thread) => `${thread.id}:${thread.worktree!.branch}`).sort().join('\n')
  useEffect(() => {
    if (!projects) return
    let live = true, visible = true
    const refresh = async () => {
      if (!visible) return
      const stale = projects.split('\n').filter((id) => Date.now() - (read.get(id)?.at ?? 0) >= FRESH_MS)
      if (!stale.length) return
      await mapWithConcurrency(stale, 2, async (id) => {
        const known = read.get(id)
        read.set(id, { at: Date.now(), pulls: known?.pulls ?? [] })
        try { read.set(id, { at: Date.now(), pulls: (await prCall(id, 'github.pr.list', { project_id: id, state: 'all', limit: 100 })).pull_requests }) } catch {}
      })
      if (live) setRevision((n) => n + 1)
    }
    void refresh()
    const timer = setInterval(() => void refresh(), FRESH_MS)
    const stop = onWindowVisibility((now) => { visible = now; void refresh() })
    return () => { live = false; clearInterval(timer); stop() }
  }, [projects])
  return useMemo(() => {
    if (!working.length) return NONE
    const found = new Map<string, PullRequest>()
    for (const id of projects.split('\n')) for (const [thread, pull] of agentPulls(working.filter((t) => t.project_id === id), read.get(id)?.pulls ?? [])) found.set(thread, pull)
    return found
  }, [projects, branches, revision])
}
