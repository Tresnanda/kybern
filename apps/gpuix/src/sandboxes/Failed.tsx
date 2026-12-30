// A thread whose sandbox couldn't start, or vanished: what happened, what was lost, and the ways on.
import { useEffect, useState } from 'react'
import { runHereLabel, sandboxFailure, sandboxLostCopy } from '../../../../packages/kybern-client/src/sandboxRecovery.ts'
import { SANDBOX_GITHUB_SUBJECT } from '../../../../packages/kybern-client/src/problems.ts'
import { SANDBOX_SUBJECTS, type SandboxGetResult, type Thread, type ThreadId } from '../../../../packages/kybern-client/src/types.ts'
import { usePendingSend } from '../composer/pending.ts'
import { ProblemRow, type ProblemButton } from '../kit/Problem.tsx'
import { resolveAction } from '../problems/actions.ts'
import { problemProps } from '../problems/props.ts'
import { callThread, useApp } from '../state.ts'
import { retrySandbox, runHere, sandboxComputer } from './recover.ts'
import { useSandboxes } from './store.ts'

/** Making a worktree with the saved work takes a moment, so the button that was pressed says it is at work. */
function useWays(thread: Thread) {
  const [busy, setBusy] = useState<'again' | 'here' | null>(null)
  const run = (which: 'again' | 'here', work: () => Promise<void>) => () => {
    if (busy) return
    setBusy(which)
    void work().finally(() => setBusy(null))
  }
  return {
    again: (label: string): ProblemButton => ({ label, busy: busy === 'again', onClick: run('again', () => retrySandbox(thread)), testId: 'sandbox-try-again' }),
    here: (label: string): ProblemButton => ({ label, busy: busy === 'here', onClick: run('here', () => runHere(thread)), testId: 'sandbox-run-here' }),
  }
}

/** What stopped this sandbox was fixed since, in the sheet its button opens or in Settings. */
function useFixed(thread: Thread): boolean {
  const { problem, since = '' } = thread.sandbox ?? {}
  const { service, agent } = (problem?.action?.params ?? {}) as { service?: string; agent?: string }
  const what = service ? `service:${service}` : agent ? `agent:${agent}` : problem?.subject === SANDBOX_GITHUB_SUBJECT ? 'github' : null
  const fixed = useSandboxes((s) => (what ? (s.mended[what] ?? 0) > Date.parse(since) : problem?.subject === SANDBOX_SUBJECTS.off && s.on))
  // Services and sign-ins are the same on every computer; a GitHub login is one computer's own.
  return fixed && !(problem?.subject === SANDBOX_GITHUB_SUBJECT && sandboxComputer(thread))
}

/**
 * One thing to do next: what has to be fixed first, and once that is done, trying again. The computer stays beside it as an offer,
 * and only ever the person's.
 */
export function SandboxFailed({ thread, waiting }: { thread: Thread; waiting: boolean }) {
  const ways = useWays(thread)
  const computer = sandboxComputer(thread)
  const fixed = useFixed(thread)
  const failure = sandboxFailure(thread.sandbox?.problem, { waiting, computer, fixed })
  const fix = resolveAction(failure.fix ?? undefined, { projectId: thread.project_id, threadId: thread.id, thread, retry: () => void retrySandbox(thread) }, 'sandbox-fix')
  return <div style={{ paddingTop: 12 }}><ProblemRow {...problemProps(failure.view, {}, 'sandbox-failure')} primary={fix ?? ways.again(failure.again.label)} secondary={ways.here(failure.runHere.label)} /></div>
}

/** After the last turn of a thread where no message waits: why the sandbox isn't there, or what went with it. */
export function SandboxEnded({ threadId, messageId }: { threadId: ThreadId; messageId?: string }) {
  const thread = useApp((s) => (s.open.thread?.id === threadId && s.open.thread.sandbox && s.open.thread.status !== 'archived' ? s.open.thread : null))
  // A message that waits says it itself (`waiting.ts`).
  const waits = !!usePendingSend(threadId, messageId)
  const stage = thread?.sandbox?.stage
  if (!thread || waits) return null
  if (stage === 'failed') return <SandboxFailed thread={thread} waiting={false} />
  return stage === 'deleted' ? <SandboxLost key={thread.sandbox!.since} thread={thread} /> : null
}

/** A reply goes on in a new sandbox, as the composer says, so only the computer is offered here. */
function SandboxLost({ thread }: { thread: Thread }) {
  const [lost, setLost] = useState<SandboxGetResult['lost']>()
  const ways = useWays(thread)
  useEffect(() => {
    let current = true
    // Without an answer the thread still says that its sandbox is deleted.
    callThread(thread.id, 'sandbox.get', { thread_id: thread.id }, (thread as { machineId?: string }).machineId).then((found) => { if (current) setLost(found.lost) }, () => {})
    return () => { current = false }
  }, [thread.id])
  const copy = sandboxLostCopy(thread.sandbox!, lost)
  if (!copy) return null
  return <div style={{ paddingTop: 12 }}><ProblemRow testId="sandbox-vanished" tone="warning" icon="alert" title={copy.title} body={copy.body} quiet={ways.here(runHereLabel(sandboxComputer(thread)))} /></div>
}
