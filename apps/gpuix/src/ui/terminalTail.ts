// A terminal's last lines, kept current while its row is on screen: the terminal's own output notifications say when to read
// `terminals.tail` again. Nothing polls, and nothing is subscribed or read while the row is offscreen or the window hidden.
import { useEffect, useState } from 'react'
import { asError } from '../../../../packages/kybern-client/src/problem.ts'
import type { TerminalsTailResult } from '../../../../packages/kybern-client/src/types.ts'
import { threadClientOrNull, requireThreadClient } from '../state.ts'
import { holdTerminalOutput } from '../terminal/output.ts'

/** At most one read in this time, however fast the terminal prints. */
const READ_MS = 400
const KEPT = 32
type Tail = { value?: TerminalsTailResult; error?: Error }
const cache = new Map<string, Tail>()
function remember(key: string, tail: Tail) {
  cache.delete(key); cache.set(key, tail)
  while (cache.size > KEPT) cache.delete(cache.keys().next().value!)
}

export function useTerminalTail(threadId: string | null, id: string, lines: number, running: boolean): Tail {
  const key = threadId && id ? `${threadId}:${id}:${lines}` : null
  const [state, setState] = useState<{ key: string | null; tail: Tail }>(() => ({ key, tail: (key && cache.get(key)) || {} }))
  useEffect(() => {
    if (!key || !running) return
    let live = true, reading = false, again = false, timer: ReturnType<typeof setTimeout> | undefined
    const show = (tail: Tail) => { remember(key, tail); if (live) setState({ key, tail }) }
    const read = () => {
      if (reading) { again = true; return }
      reading = true
      Promise.resolve().then(() => requireThreadClient(threadId).call('terminals.tail', { terminal_id: id, lines })).then(value => show({ value }), error => {
        // A refresh that fails keeps the lines that were read.
        if (!cache.get(key)?.value) show({ error: asError(error) })
      }).finally(() => { reading = false; if (again && live) { again = false; soon() } })
    }
    const soon = () => { timer ??= setTimeout(() => { timer = undefined; if (live) read() }, READ_MS) }
    read()
    const client = threadClientOrNull(threadId)
    // A finished terminal prints nothing more.
    if (!client || cache.get(key)?.value?.terminal.alive === false) return () => { live = false }
    const mine = (params: unknown) => (params as { terminal_id?: string }).terminal_id === id
    const hold = holdTerminalOutput(client, id)
    const subscribe = () => void client.call('terminals.subscribe', { terminal_id: id, replay: false }).catch(() => {})
    if (hold.alone) subscribe()
    let dropped = false
    const stops = [
      client.onNotification('terminal.output', params => { if (mine(params)) soon() }),
      client.onNotification('terminal.exited', params => { if (mine(params)) soon() }),
      // The daemon dropped output for this client, or the connection came back: ask for it again.
      client.onNotification('terminal.lagged', params => { if (mine(params)) { subscribe(); soon() } }),
      client.onStatus(status => { if (status !== 'open') dropped = true; else if (dropped) { dropped = false; subscribe(); soon() } }),
    ]
    return () => { live = false; clearTimeout(timer); stops.forEach(stop => stop()); hold.release() }
  }, [key, running])
  return state.key === key ? state.tail : (key && cache.get(key)) || {}
}
