// A move that has not started: it waits in the outbox of the thread's own machine until the turn ends and the other machine is
// there, or it could not go. Read once per opened thread and followed by `outbox.changed`; with one machine nothing is asked.
import { useEffect, useState } from 'react'
import type { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import { OUTBOX_CHANGED_NOTIFICATION, type OutboxItem } from '../../../../packages/kybern-client/src/types.ts'
import { load as loadEnvironmentPreference, save as saveEnvironmentPreference } from '../shell/persist.ts'
import { machineHub } from '../machines/index.ts'
import { callThread, threadClient } from '../state.ts'

const ofThread = (item: OutboxItem, threadId: string) => item.kind === 'move' && (item.payload as { source_thread_id?: string } | null)?.source_thread_id === threadId
/** The thread's newest move, while it is still to go or could not. */
export function pendingMove(items: readonly OutboxItem[], threadId: string): OutboxItem | null {
  const newest = items.filter((item) => ofThread(item, threadId)).sort((a, b) => b.created_at.localeCompare(a.created_at))[0]
  return newest && newest.state !== 'delivered' && newest.state !== 'cancelled' ? newest : null
}

/** Moves on their way, by thread: a message sent meanwhile stops them (`keepHere`). */
const waiting = new Map<string, OutboxItem>()

export function useWaitingMove(threadId: string, machineId: string | undefined): OutboxItem | null {
  const [item, setItem] = useState<OutboxItem | null>(null)
  useEffect(() => {
    setItem(null)
    if (machineHub().machineCount <= 1) return
    let client: KybernClient | null
    try { client = threadClient(threadId, machineId) } catch { return }
    if (!client) return
    let live = true
    const items = new Map<string, OutboxItem>()
    const show = () => {
      const next = pendingMove([...items.values()], threadId)
      if (next && (next.state === 'queued' || next.state === 'sending')) waiting.set(threadId, next); else waiting.delete(threadId)
      setItem(next)
    }
    const stop = client.onNotification(OUTBOX_CHANGED_NOTIFICATION, (params) => {
      const changed = params as OutboxItem | undefined
      if (live && changed && ofThread(changed, threadId)) { items.set(changed.id, changed); show() }
    })
    client.call('outbox.list', {}).then((result) => {
      if (!live) return
      for (const entry of result.items) if (ofThread(entry, threadId) && !items.has(entry.id)) items.set(entry.id, entry)
      show()
    }).catch(() => { /* An older daemon has no outbox: nothing waits. */ })
    return () => { live = false; stop(); waiting.delete(threadId) }
  }, [threadId, machineId])
  return item
}

const DISMISSED = 'kybern.moves.dismissed'
const dismissed = () => loadEnvironmentPreference<string[]>(DISMISSED, [])
/** A move that could not go says so until the person has seen it; the notice in the thread keeps the reason. */
export const isDismissed = (item: OutboxItem) => item.state !== 'queued' && item.state !== 'sending' && dismissed().includes(item.id)
export const dismissMove = (item: OutboxItem) => saveEnvironmentPreference(DISMISSED, [...dismissed().filter((id) => id !== item.id), item.id].slice(-50))

export const keepHere = (threadId: string, item: OutboxItem, machineId?: string) => callThread(threadId, 'outbox.cancel', { id: item.id }, machineId)
export const moveAgain = (threadId: string, item: OutboxItem, machineId?: string) => callThread(threadId, 'outbox.retry', { id: item.id }, machineId)

/** Writing to a thread that waits to move keeps it here; null when none waits, so an ordinary send goes in the same frame. */
export function stayForMessage(threadId: string, machineId?: string): Promise<unknown> | null {
  const item = waiting.get(threadId)
  // One that has started already answers for itself: the send is refused while the thread is moving.
  return item ? keepHere(threadId, item, machineId).catch(() => {}) : null
}
