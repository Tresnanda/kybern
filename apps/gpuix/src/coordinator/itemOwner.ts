// The note or task an agent wrote lives on the machine its thread runs on (#445): its card reads it there, and opening it
// remembers that machine so the Notes and Tasks pages read and write it there too.
import type { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import { OfflineError } from '../../../../packages/kybern-client/src/machines.ts'
import type { MachineId, ThreadId } from '../../../../packages/kybern-client/src/types.ts'

export interface ItemOwnerDeps {
  /** The machine a thread runs on; `undefined` for the one the user is at. */
  machineOf: (threadId: ThreadId) => MachineId | undefined
  /** Another machine's client; throws `OfflineError` while it is away. */
  clientFor: (machineId: MachineId) => KybernClient
  /** The app's own connection. */
  local: () => KybernClient | null
  name: (machineId: MachineId) => string | undefined
}

/** The machine that holds an item an agent in `threadId` wrote, or `undefined` for this one. */
export function agentItemOwner(threadId: ThreadId | null | undefined, deps: ItemOwnerDeps): { id: MachineId; name: string } | undefined {
  const machine = threadId ? deps.machineOf(threadId) : undefined
  return machine ? { id: machine, name: deps.name(machine) ?? 'that machine' } : undefined
}

/** The client to read that item with, or `null` while its machine is away (the card keeps what the tool reported). */
export function agentItemClient(threadId: ThreadId | null | undefined, deps: ItemOwnerDeps): KybernClient | null {
  const owner = agentItemOwner(threadId, deps)
  if (!owner) return deps.local()
  try { return deps.clientFor(owner.id) } catch (error) { if (error instanceof OfflineError) return null; throw error }
}
