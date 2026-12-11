// Which machine Settings → Tools manages. With one machine there is no choice and the page is this computer's, as it always was;
// with more, a chip in the page's heading picks one, and every call the page and its sheets make goes to that machine's daemon
// (`toolsClient`). The pick outlives the page while the app runs. `undefined` stands for the machine this window is connected to.
import { createContext, useContext, useSyncExternalStore } from 'react'
import type { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import type { MachineId } from '../../../../packages/kybern-client/src/types.ts'
import { machineHub } from '../machines/index.ts'
import { requireClient } from '../state.ts'
export { toolsMachineOf, toolsMachineOptions, toolsSupport, type ToolsMachineOption, type ToolsMachineRow } from './machinePick.ts'

// ---- the pick ----

let picked: MachineId | null = null
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

export function pickToolsMachine(machineId: MachineId | null) {
  if (picked === machineId) return
  picked = machineId
  for (const listener of listeners) listener()
}

export const usePickedToolsMachine = () => useSyncExternalStore(subscribe, () => picked)

// ---- the machine the page's parts act on ----

/** The machine Tools and its sheets act on; outside Tools (a thread's card, a proposal) it is this window's. */
export const ToolsMachine = createContext<MachineId | undefined>(undefined)
export const useToolsMachine = () => useContext(ToolsMachine)

/** That machine's client: this window's connection, or the hub's (throws the offline error naming an away machine). */
export function toolsClient(machineId: MachineId | undefined): KybernClient {
  return machineId ? machineHub().clientFor(machineId) : requireClient()
}

const REACHABLE = new Set(['online', 'relaying', 'needs-update'])

/** What another machine's daemon said it can do, once it has answered. */
export function featuresOfMachine(machineId: MachineId): readonly string[] | null {
  const connection = machineHub().set.connection(machineId)
  if (!connection || !REACHABLE.has(connection.status)) return null
  return connection.info?.features ?? null
}
