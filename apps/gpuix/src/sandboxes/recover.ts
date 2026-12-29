// The two ways on for a thread whose sandbox failed or is gone (`packages/kybern-client/src/sandboxRecovery.ts` has the words).
// Both are only ever the person's own tap, and both go to the computer that has the thread.
import { leaveUnsavedAsk } from '../../../../packages/kybern-client/src/sandboxRecovery.ts'
import type { Thread } from '../../../../packages/kybern-client/src/types.ts'
import { machineNameOf } from '../problems/describe.ts'
import { toastProblem } from '../problems/toast.ts'
import { callThread, machineOfThreadId, type StateThread } from '../state.ts'
import { showSandboxSheet } from './store.ts'

const machineOf = (thread: Thread) => (thread as StateThread).machineId ?? machineOfThreadId(thread.id)
/** Where the thread lives, when that isn't this computer. */
export const sandboxComputer = (thread: Thread): string | undefined => machineNameOf(machineOf(thread))

/** The same sandbox again, or a new one with the saved work; the messages that wait go to it. */
export async function retrySandbox(thread: Thread) {
  try { await callThread(thread.id, 'sandbox.retry', { thread_id: thread.id }, machineOf(thread)) }
  catch (error) { toastProblem(error, { action: 'start the sandbox', projectId: thread.project_id }) }
}

/** The thread goes on on its computer. Work that is only in the sandbox stops it first, and the person decides about that. */
export async function runHere(thread: Thread, leaveUnsaved = false) {
  try { await callThread(thread.id, 'sandbox.run_here', { thread_id: thread.id, ...(leaveUnsaved ? { leave_unsaved: true } : {}) }, machineOf(thread)) }
  catch (error) {
    const ask = leaveUnsaved ? null : leaveUnsavedAsk(error, sandboxComputer(thread))
    if (ask) return showSandboxSheet({ kind: 'leave_unsaved', thread, ask })
    toastProblem(error, { action: `run it on ${sandboxComputer(thread) ?? 'this computer'}`, projectId: thread.project_id })
  }
}
