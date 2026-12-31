import type { Thread } from '../../../../packages/kybern-client/src/types.ts'
import { machineHub } from '../machines/index.ts'
import { threadHasTab } from '../split/store.ts'
import { getState, machineOfThreadId } from '../state.ts'
import { tabKey, type Tab } from '../tabs/model.ts'
import { firstPhone } from './model.ts'
import { desktopId, getRemote } from './store.ts'

/** Where the thread runs, as a phone's `place`: its sandbox, else its machine. */
export const phoneHome = (thread: Pick<Thread, 'id' | 'sandbox'>): string | undefined => desktopId(thread) ?? machineOfThreadId(thread.id) ?? machineHub().localMachineId ?? undefined

/** What the + menu opens: a phone that has no tab yet, so a second one stands beside the first. */
export function nextPhoneTab(threadId: string): Tab {
  const { phones } = getRemote(), thread = getState().threads.find((one) => one.id === threadId)
  const left = phones.filter((phone) => !threadHasTab(threadId, tabKey({ kind: 'phone', id: phone.id })))
  const phone = firstPhone(left.length ? left : phones, thread && phoneHome(thread))
  return { kind: 'phone', ...(phone ? { id: phone.id } : {}) }
}
