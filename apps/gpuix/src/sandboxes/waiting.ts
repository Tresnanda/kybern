// A message to a thread whose sandbox isn't up waits at the daemon until the sandbox takes it. The person sent it, so it
// stands in the conversation like any other, with one live line under it: what the sandbox is doing, or what stopped it.
import { useEffect, useMemo } from 'react'
import { sandboxStartingLine } from '../../../../packages/kybern-client/src/sandboxes.ts'
import type { QueuedMessage, SandboxStage, Thread, ThreadId } from '../../../../packages/kybern-client/src/types.ts'
import { addPending, pendingFor, removePending, updatePending, usePendingSends, type PendingSend } from '../composer/pending.ts'
import { useApp } from '../state.ts'

/** The sandbox can take messages: one that waits then is an ordinary queued follow-up. */
const UP: ReadonlySet<SandboxStage> = new Set(['working', 'idle'])

const NONE: QueuedMessage[] = []

/** The queue without what waits for the sandbox; that is shown in the conversation instead. */
export function useSandboxQueue(threadId: ThreadId, queued: QueuedMessage[]): QueuedMessage[] {
  const stage = useApp((s) => (s.open.thread?.id === threadId ? s.open.thread.sandbox?.stage : undefined))
  const waits = !!stage && !UP.has(stage)
  const pending = usePendingSends(threadId)
  useEffect(() => {
    if (!waits) return
    for (const item of queued) {
      const shown = pendingFor(threadId).find((send) => send.id === item.id)
      if (!shown) addPending({ id: item.id, threadId, message: item.message, at: new Date().toISOString(), delivery: 'send', state: 'waiting' })
      else if (shown.state === 'accepted') updatePending(threadId, item.id, { state: 'waiting' })
    }
  }, [waits, queued, pending, threadId])
  // Back up, or without a sandbox: what still waits is a follow-up in the tray again, unless its turn already began.
  useEffect(() => {
    if (waits) return
    for (const send of pendingFor(threadId)) if (send.state === 'waiting' && queued.some((item) => item.id === send.id)) removePending(threadId, send.id)
  }, [waits, queued, threadId])
  return useMemo(() => (waits ? NONE : queued), [waits, queued])
}

export interface SandboxWait {
  line: string | null
  /** The thread, when its sandbox couldn't start. */
  failed: Thread | null
}

/** What the last message of a sandbox thread waits for; `null` when it doesn't wait for a sandbox. */
export function useSandboxWait(threadId: ThreadId, send: PendingSend | null, isLast: boolean): SandboxWait | null {
  const thread = useApp((s) => (isLast && s.open.thread?.id === threadId && s.open.thread.sandbox ? s.open.thread : null))
  const sandbox = thread?.sandbox
  if (!thread || !sandbox || !send || send.state === 'failed') return null
  if (sandbox.stage === 'failed') return { line: null, failed: thread }
  if (UP.has(sandbox.stage)) return null
  // Asleep or deleted with a message waiting: it is about to be woken or made again.
  const step = sandbox.stage === 'starting' ? sandbox.step : sandbox.stage === 'asleep' ? 'waking' : null
  return { line: sandboxStartingLine({ step: step ?? null, slow_start: sandbox.slow_start }, thread.provider.kind), failed: null }
}
