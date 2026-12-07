// A synchronous user action on a thread whose machine is away (#453): toast "<Machine> is offline" and do nothing else. Async actions
// call `requireThreadClient` inside their own try, so the error they already show names the machine.
import { isMachineAway } from '../machines/away.ts'
import type { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import { requireThreadClient } from '../state.ts'
import { toastProblem } from './toast.ts'

/** `get()`, or `null` after toasting the problem when it threw because its machine is away. Any other error still throws. */
export function orToastWhenAway<T>(get: () => T, action: string, show: typeof toastProblem = toastProblem): T | null {
  try { return get() } catch (error) {
    if (!isMachineAway(error)) throw error
    show(error, { action })
    return null
  }
}

/** The client of the machine that owns a thread, or `null` after toasting that the machine is offline. `action` is what was being done. */
export function threadClientOrToast(id: string, action: string, machineId?: string): KybernClient | null {
  return orToastWhenAway(() => requireThreadClient(id, machineId), action)
}
