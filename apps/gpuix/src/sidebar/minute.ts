// One clock for the ages in the sidebar: it ticks once a minute, and only while a row shows one.
import { useSyncExternalStore } from 'react'

let now = Date.now()
let timer: ReturnType<typeof setInterval> | null = null
const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  timer ??= setInterval(() => { now = Date.now(); for (const l of listeners) l() }, 60_000)
  return () => {
    listeners.delete(listener)
    if (!listeners.size && timer) { clearInterval(timer); timer = null }
  }
}

export const useMinute = () => useSyncExternalStore(subscribe, () => now)
