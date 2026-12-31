import { createContext, useContext, useEffect, useRef } from 'react'

/** Takes files dropped anywhere on a pane. */
type Take = (paths: string[]) => void

/**
 * One pane's drop state, outside React: a drag changes it without rendering the pane, only the overlay that reads it
 * (`composer/DropPane.tsx`).
 */
export interface DropZone {
  over: () => boolean
  setOver: (over: boolean) => void
  subscribe: (listener: () => void) => () => void
  /** The composer that takes this pane's files, while one is there and can be written in. */
  register: (take: Take) => () => void
  ready: () => boolean
  /** Hands the files to the composer; with none yet (its chat is about to be shown), to the next one that registers. */
  drop: Take
  /** The pane shows another thread: files that still wait for a composer are not for this one. */
  forget: () => void
}

export function createDropZone(): DropZone {
  let over = false, waiting: string[] | null = null
  const takers: Take[] = []
  const listeners = new Set<() => void>()
  return {
    over: () => over,
    setOver(next) {
      if (over === next) return
      over = next
      for (const listener of listeners) listener()
    },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    register(take) {
      takers.push(take)
      if (waiting) { const paths = waiting; waiting = null; take(paths) }
      return () => { takers.splice(takers.indexOf(take), 1) }
    },
    ready: () => takers.length > 0,
    drop(paths) {
      const take = takers.at(-1)
      if (take) take(paths)
      else waiting = paths
    },
    forget() { waiting = null },
  }
}

export const DropZoneContext = createContext<DropZone | null>(null)

/** The composer's side: takes the files dropped on its pane while `on`. False outside a pane, where it needs a drop target of its own. */
export function useTakesDrops(on: boolean, take: Take): boolean {
  const zone = useContext(DropZoneContext)
  const latest = useRef(take)
  latest.current = take
  useEffect(() => (zone && on ? zone.register((paths) => latest.current(paths)) : undefined), [zone, on])
  return !!zone
}
