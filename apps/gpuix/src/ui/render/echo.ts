// A control's value while the sandbox catches up. The block owns the value, but its answer takes a round trip through the
// worker, so the control shows the reader's change at once and the block's value once it has settled:
//
//   change ─► show it now ─► the block's prop moves ─► 120 ms after the last move, show the prop (a clamp wins here)
//                         └► the prop never moves ───► after 800 ms, show the prop (a refusal wins here)
//
// Nothing older than the reader's last change can flash by: answers to earlier steps of a drag arrive while a newer one is held.
import { useEffect, useRef, useState } from 'react'

const SETTLE_MS = 120, REFUSED_MS = 800

/** `owned`: the block passed the value and hears about changes. Otherwise the control keeps its own. */
export function useEcho<T>(prop: T, owned: boolean): [T, (value: T) => void] {
  const [held, setHeld] = useState<{ value: T } | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const release = (ms: number) => { clearTimeout(timer.current); timer.current = setTimeout(() => setHeld(null), ms) }
  const first = useRef(true)
  useEffect(() => () => clearTimeout(timer.current), [])
  useEffect(() => {
    if (first.current) { first.current = false; return }
    if (owned) release(SETTLE_MS); else setHeld(null)
  }, [prop])
  return [held ? held.value : prop, value => { setHeld({ value }); if (owned) release(REFUSED_MS) }]
}
