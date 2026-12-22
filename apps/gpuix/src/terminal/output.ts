// `terminal.output` is one subscription per terminal and connection on the daemon, whoever asks for it: a terminal's tab and
// a row that shows its tail (`ui/terminalTail.ts`) share it, and it ends with its last holder.
import type { KybernClient } from '../../../../packages/kybern-client/src/client.ts'

const holders = new WeakMap<KybernClient, Map<string, number>>()

/** Keep the terminal's output coming; `alone` says nobody held it before. Release once. */
export function holdTerminalOutput(client: KybernClient, id: string): { alone: boolean; release: () => void } {
  let counts = holders.get(client)
  if (!counts) holders.set(client, counts = new Map())
  const own = counts, before = own.get(id) ?? 0
  own.set(id, before + 1)
  let held = true
  return {
    alone: before === 0,
    release: () => {
      if (!held) return
      held = false
      const left = (own.get(id) ?? 1) - 1
      if (left > 0) { own.set(id, left); return }
      own.delete(id)
      void client.call('terminals.unsubscribe', { terminal_id: id }).catch(() => {})
    },
  }
}
