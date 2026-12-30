// What a sandbox thread's menu can do. Every call goes to the machine that owns the thread. The ways on after a failure are in
// `recover.ts`.
import { deleteSandboxAsk, deleteSandboxAskAgain } from '../../../../packages/kybern-client/src/sandboxRecovery.ts'
import { canDeleteSandbox } from '../../../../packages/kybern-client/src/sandboxes.ts'
import type { SandboxDeleteParams, Thread } from '../../../../packages/kybern-client/src/types.ts'
import { goPage, openThread } from '../nav/history.ts'
import { loadSandboxAgents } from '../nav/live.ts'
import { getNav } from '../nav/store.ts'
import { revealQuietly } from '../platform/os.ts'
import { toastProblem } from '../problems/toast.ts'
import { toast } from '../shell/toasts.tsx'
import { callThread, getState, machineOfThreadId, type StateThread } from '../state.ts'
import { machineHub } from '../machines/index.ts'
import { disconnectService, showSandboxSheet } from './store.ts'

const machineOf = (thread: Thread) => (thread as StateThread).machineId ?? machineOfThreadId(thread.id)
const isHere = (machine: string | undefined) => !machine || machine === machineHub().localMachineId
const context = (thread: Thread, action: string) => ({ action, projectId: thread.project_id })

export async function sleepSandbox(thread: Thread) {
  try { await callThread(thread.id, 'sandbox.sleep', { thread_id: thread.id }, machineOf(thread)) }
  catch (error) { toastProblem(error, context(thread, 'put the sandbox to sleep')) }
}

/** Ask first, naming every thread in it, or what is lost when its work can't be saved. */
export async function askDeleteSandbox(thread: Thread) {
  try {
    const found = await callThread(thread.id, 'sandbox.get', { thread_id: thread.id }, machineOf(thread))
    showSandboxSheet({ kind: 'delete', thread, ask: deleteSandboxAsk(thread, found, titleOf) })
  } catch (error) { toastProblem(error, context(thread, 'read the sandbox')) }
}
export async function deleteSandbox(thread: Thread, params: SandboxDeleteParams) {
  try { await callThread(thread.id, 'sandbox.delete', params, machineOf(thread)) }
  catch (error) {
    // Another thread joined, or more work would be lost, since the question was asked: ask again with what is there now.
    const now = await callThread(thread.id, 'sandbox.get', { thread_id: thread.id }, machineOf(thread)).catch(() => null)
    if (now && deleteSandboxAskAgain(params, now)) return showSandboxSheet({ kind: 'delete', thread, ask: deleteSandboxAsk(thread, now, titleOf) })
    toastProblem(error, context(thread, 'delete the sandbox'))
  }
}
/** Leads to the sandboxes of `ids`, one thread each: the question for one, the list for several. */
export function leadToDelete(ids: readonly string[]) {
  if (ids.length > 1) return goPage('sandboxes')
  const thread = getState().threads.find((item) => item.id === ids[0])
  // Without a box to ask about, or while it saves, the thread says how far it is.
  if (thread?.sandbox && canDeleteSandbox(thread.sandbox)) void askDeleteSandbox(thread)
  else if (ids[0]) openThread(ids[0])
}

/** The work in a worktree on the computer that keeps the thread. */
export async function checkOutHere(thread: Thread) {
  const machine = machineOf(thread)
  try {
    const { path, branch } = await callThread(thread.id, 'sandbox.check_out', { thread_id: thread.id }, machine)
    const here = isHere(machine)
    toast.success(here ? 'Checked out on this computer' : `Checked out on ${machineHub().set.displayName(machine!)}`, { description: branch, ...(here ? { action: { label: 'Show folder', onClick: () => revealQuietly(path) } } : {}) })
  } catch (error) { toastProblem(error, context(thread, 'check out the work')) }
}

/** Without the question, where sandboxes are still there; it names their threads, agents too. */
export async function askDisconnectService(service: string) {
  const left = await disconnectService(service)
  if (!left) return
  if (titlesOf(left.threads).some((title) => !title)) await loadSandboxAgents()
  showSandboxSheet({ kind: 'disconnect', service, ...left })
}

/** Titles of `ids`, for a sentence that names them. */
export const titlesOf = (ids: readonly string[]): string[] => ids.map((id) => titleOf(id) ?? '')
const titleOf = (id: string): string | undefined => (getState().threads.find((thread) => thread.id === id) ?? getNav().children[id])?.title
