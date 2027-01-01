// "Mark as done" (⌘⇧D, the check on a thread's row, its menus): the reader is finished with a thread, so it waits in Done until a
// message or its agent brings it back. Nothing stops or is cleaned up; that is Archive. After T3 Code's settled threads: the next
// thread opens, and a toast takes it back.
import { inOlder } from '../../../../packages/kybern-client/src/older.ts'
import { pendingBadge } from '../../../../packages/kybern-client/src/threadAttention.ts'
import { FREE_CHAT_PROJECT_ID, THREADS_DONE_FEATURE, type Thread } from '../../../../packages/kybern-client/src/types.ts'
import { infoOf, primaryId } from '../accounts/store.ts'
import { toastProblem } from '../problems/toast.ts'
import { toast } from '../shell/toasts.tsx'
import { inCurrentSpace } from '../spaces/current.ts'
import { getState, set, type StateThread } from '../state.ts'
import { updateThread } from './actions.ts'
import { newFreeChat, newThread, openThread } from './history.ts'
import { getNav } from './store.ts'

/** `ready` to be marked, `busy` with work or a question, already `done`, or `null`: not a thread that can be. */
export type DoneStep = 'ready' | 'busy' | 'done' | null

export function doneStep(thread: Thread | null | undefined): DoneStep {
  if (!thread || thread.parent_thread_id || thread.subagent || thread.inbound || thread.coordinator_project_id || thread.status === 'archived') return null
  const nav = getNav()
  if (inOlder(thread, nav)) return 'done'
  const machine = (thread as StateThread).machineId ?? primaryId()
  if (!machine || !infoOf(machine)?.features?.includes(THREADS_DONE_FEATURE)) return null
  const waits = (thread.status !== 'idle' && thread.status !== 'failed') || nav.activity[thread.id] === 'working' || !!pendingBadge(thread.status, nav.pending[thread.id])
  return waits ? 'busy' : 'ready'
}

let listed: readonly string[] = []
/** The threads the sidebar lists outside Done, top to bottom. */
export function noteListed(ids: readonly string[]) {
  listed = ids
}

/** The thread after this one in the sidebar, round from the end to the top; without a sidebar, the newest one. */
export function nextThread(id: string): StateThread | null {
  const { threads, sidebarOpen } = getState(), nav = getNav()
  const at = sidebarOpen ? listed.indexOf(id) : -1
  const order = at >= 0
    ? [...listed.slice(at + 1), ...listed.slice(0, at)]
    : [...threads].filter((thread) => thread.id !== id && inCurrentSpace(thread.project_id)).sort((a, b) => b.updated_at.localeCompare(a.updated_at)).map((thread) => thread.id)
  for (const next of order) {
    const thread = threads.find((thread) => thread.id === next)
    if (thread && !thread.coordinator_project_id && !inOlder(thread, nav)) return thread as StateThread
  }
  return null
}

const put = (thread: Thread) => set({ threads: getState().threads.map((listed) => (listed.id === thread.id ? { ...listed, pinned: thread.pinned, older_at: thread.older_at, done_at: thread.done_at } : listed)) })

export async function markDone(thread: Thread) {
  const reading = getState().selectedId === thread.id && getNav().page === 'home'
  const next = reading ? nextThread(thread.id) : null
  const now = new Date().toISOString()
  // It leaves at once; the daemon's answer confirms it.
  put({ ...thread, pinned: false, older_at: now, done_at: now })
  if (next) openThread(next.id, next.machineId)
  else if (reading) (thread.project_id === FREE_CHAT_PROJECT_ID ? newFreeChat() : newThread(thread.project_id))
  const back = () => {
    put(thread)
    if (reading) openThread(thread.id, (thread as StateThread).machineId)
  }
  const failed = (action: string) => (error: unknown) => { toastProblem(error, { action, projectId: thread.project_id }) }
  try {
    await updateThread(thread.id, { done: true })
  } catch (error) {
    back()
    return failed('mark the thread as done')(error)
  }
  toast('Marked as done', {
    id: `done:${thread.id}`,
    duration: 5000,
    action: { label: 'Undo', onClick: () => { back(); void updateThread(thread.id, { done: false, pinned: thread.pinned }).catch(failed('move the thread back')) } },
  })
}

/** Out of Done, to the top of its list. */
export function moveBack(thread: Thread) {
  void updateThread(thread.id, { move_out_of_older: true }).catch((error) => toastProblem(error, { action: 'move the thread back', projectId: thread.project_id }))
}

/** ⌘⇧D on the open thread. */
export function toggleDone(): boolean {
  const { selectedId, threads } = getState()
  const thread = threads.find((thread) => thread.id === selectedId)
  const step = doneStep(thread)
  if (step === 'ready') void markDone(thread!)
  else if (step === 'done') moveBack(thread!)
  else if (step === 'busy') toast('This thread is still working', { id: 'done:busy', duration: 3000 })
  return step !== null
}
