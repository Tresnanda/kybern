// The window goes where the thread goes: a pane showing a thread that has moved opens the thread that continues it, with
// what was typed, and Back does not return to the read-only copy.
import { useEffect } from 'react'
import { machineHub } from '../machines/index.ts'
import { continuationOf, type StateThread } from '../machines/merged.ts'
import { openThread, replaceNavigation } from '../nav/history.ts'
import { selectPaneThread, useApp, usePaneAccess } from '../state.ts'
import { carryDraft } from '../Composer.tsx'

/** Copies opened on purpose, to read what stayed behind; these are not followed. */
const reading = new Set<string>()
export function openMovedCopy(threadId: string, machineId: string) {
  reading.add(threadId)
  openThread(threadId, machineId)
}

export function useFollowMove(selectedId: string) {
  const pane = usePaneAccess()
  const next = useApp((s): StateThread | null => {
    const thread = s.open.thread?.id === selectedId ? s.open.thread : null
    if (!thread?.moved || reading.has(selectedId)) return null
    const found = continuationOf(thread, s.threads, machineHub().localMachineId)
    // A machine that is away has nothing to open: the bar says where the thread went.
    return found && !found.offline ? found : null
  })
  useEffect(() => {
    if (!next || pane.frozen) return
    carryDraft(pane.id, selectedId, next.id)
    // The old page stays up until the new one has loaded, so nothing blinks.
    replaceNavigation(() => { void selectPaneThread(pane.id, next.id, true, next.machineId).catch(() => {}) })
  }, [next?.id, next?.machineId, pane, selectedId])
}
