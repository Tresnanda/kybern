// What a sandbox thread's menu can do. Every call goes to the machine that owns the thread. The ways on after a failure are in
// `recover.ts`.
import { deleteAheadCopy, deletePreparedCopy } from '../../../../packages/kybern-client/src/sandboxList.ts'
import { deleteSandboxAsk, deleteSandboxAskAgain } from '../../../../packages/kybern-client/src/sandboxRecovery.ts'
import { canDeleteSandbox } from '../../../../packages/kybern-client/src/sandboxes.ts'
import type { MachineId, SandboxDeleteParams, SandboxListItem, Thread } from '../../../../packages/kybern-client/src/types.ts'
import { goPage, openThread } from '../nav/history.ts'
import { getNav } from '../nav/store.ts'
import { revealQuietly } from '../platform/os.ts'
import { toastProblem } from '../problems/toast.ts'
import { toast } from '../shell/toasts.tsx'
import { callThread, getState, machineOfThreadId } from '../state.ts'
import { machineHub } from '../machines/index.ts'
import { readSandboxes, threadIn, type KeptSandbox } from './list.ts'
import { disconnectService, showSandboxSheet } from './store.ts'

/** A thread that names its sandbox. One of an agent isn't in a client's lists, so this is all there is to know of it. */
export type SandboxThread = Pick<Thread, 'id' | 'project_id' | 'sandbox'> & { machineId?: MachineId }
/** The sandbox of a row on the page, by a thread in it. */
export function threadOfListed(item: KeptSandbox): SandboxThread | undefined {
  const id = threadIn(item)
  return id ? { id, project_id: item.project_id, sandbox: { service: item.service, box_id: item.box_id, ...(item.name ? { name: item.name } : {}) } as Thread['sandbox'], ...(item.machineId ? { machineId: item.machineId } : {}) } : undefined
}

const machineOf = (thread: SandboxThread) => thread.machineId ?? machineOfThreadId(thread.id)
const isHere = (machine: string | undefined) => !machine || machine === machineHub().localMachineId
const context = (thread: Pick<Thread, 'project_id'>, action: string) => ({ action, projectId: thread.project_id })

export async function sleepSandbox(thread: SandboxThread) {
  try { await callThread(thread.id, 'sandbox.sleep', { thread_id: thread.id }, machineOf(thread)) }
  catch (error) { toastProblem(error, context(thread, 'put the sandbox to sleep')) }
}

/** Ask first, naming the threads that use it, or what is lost when its work can't be saved. `listed` is its row on the page. */
export async function askDeleteSandbox(thread: SandboxThread, listed?: SandboxListItem) {
  try { showSandboxSheet({ kind: 'delete', thread, ask: await deleteQuestion(thread, listed) }) }
  catch (error) { toastProblem(error, context(thread, 'read the sandbox')) }
}
async function deleteQuestion(thread: SandboxThread, listed?: SandboxListItem) {
  const [found, item] = await Promise.all([
    callThread(thread.id, 'sandbox.get', { thread_id: thread.id }, machineOf(thread)),
    listed ?? readSandboxes().then((all) => all.find((one) => one.box_id === thread.sandbox?.box_id)),
  ])
  return deleteSandboxAsk(thread, found, titleOf, item)
}
export async function deleteSandbox(thread: SandboxThread, params: SandboxDeleteParams) {
  try { await callThread(thread.id, 'sandbox.delete', params, machineOf(thread)) }
  catch (error) {
    // Another thread joined, or more work would be lost, since the question was asked: ask again with what is there now.
    const now = await callThread(thread.id, 'sandbox.get', { thread_id: thread.id }, machineOf(thread)).catch(() => null)
    if (now && deleteSandboxAskAgain(params, now)) return askDeleteSandbox(thread)
    toastProblem(error, context(thread, 'delete the sandbox'))
  }
}

/** What new sandboxes are copied from, and one made ahead of its threads: neither has a thread to name it by. */
export const askDeleteUnused = (item: KeptSandbox) => showSandboxSheet({ kind: 'delete_unused', item, ask: item.ahead ? deleteAheadCopy(item) : deletePreparedCopy(item) })
export async function deleteUnused(item: KeptSandbox) {
  try { await callThread(null, item.ahead ? 'sandboxes.delete' : 'sandboxes.prepared.delete', { box_id: item.box_id }, item.machineId) }
  catch (error) { toastProblem(error, context(item, 'delete the sandbox')) }
}
export async function renameSandbox(item: KeptSandbox, name: string) {
  try { await callThread(null, 'sandboxes.rename', { box_id: item.box_id, name }, item.machineId) }
  catch (error) { toastProblem(error, context(item, 'rename the sandbox')) }
}
/** Go on with one that was made ahead, where it stopped. */
export async function retryAhead(item: KeptSandbox) {
  try { await callThread(null, 'sandboxes.retry', { box_id: item.box_id }, item.machineId) }
  catch (error) { toastProblem(error, context(item, 'set up the sandbox')) }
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

/** Without the question, where sandboxes are still there; it names the threads that use them. */
export async function askDisconnectService(service: string) {
  const left = await disconnectService(service)
  if (!left) return
  const used = left.threads.length ? (await readSandboxes()).filter((item) => item.service === service).flatMap((item) => item.used_by) : []
  const titles = new Map(used.map((use) => [use.thread_id, use.title]))
  showSandboxSheet({ kind: 'disconnect', service, titles: titles.size ? [...titles.values()] : left.threads.map((id) => titleOf(id) ?? '') })
}

const titleOf = (id: string): string | undefined => (getState().threads.find((thread) => thread.id === id) ?? getNav().children[id])?.title
