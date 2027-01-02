// The one sheet over Settings → Machines. Every door on the page opens its sheet here, so there is never a second one on top: a sheet
// that leads to another is replaced by it.
import { createStore } from '../onboarding/store.ts'

export type MachinesSheet =
  | { kind: 'computer'; id: string; /** Start with the name, to change it. */ rename?: boolean }
  | { kind: 'remove-computer'; id: string }
  | { kind: 'phone'; id: string }
  | { kind: 'account' }
  | { kind: 'network' }
  | { kind: 'add'; /** Straight to the code of a computer that was found. */ code?: boolean }

const store = createStore<{ sheet: MachinesSheet | null }>({ sheet: null })
export const openMachinesSheet = (sheet: MachinesSheet) => store.set({ sheet })
export const closeMachinesSheet = () => store.set({ sheet: null })
export const useMachinesSheet = () => store.use((s) => s.sheet)
