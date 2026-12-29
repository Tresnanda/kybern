import { useGpuixRequired } from '@gpuix/react'
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { onWindowResize, observeElementBounds, type ElementBoundsEvent, type WindowResizeEvent } from './layout.ts'

/** One startup read, then post-paint native events. */
export function useNativeWindowSize(): WindowResizeEvent {
  const renderer = useGpuixRequired()
  const [size, setSize] = useState<WindowResizeEvent>(() => ({ ...renderer.getWindowSize!(), scaleFactor: 1, frame: 0 }))
  useEffect(() => onWindowResize(renderer, setSize), [renderer])
  return size
}

/** Subscribe after mounting a unique test ID. Null while unpainted/unmounted. */
export function useElementBounds(testId: string): ElementBoundsEvent | null {
  const renderer = useGpuixRequired()
  const [event, setEvent] = useState<ElementBoundsEvent | null>(null)
  useEffect(() => observeElementBounds(renderer, { testId }, setEvent), [renderer, testId])
  return event
}

// One native observer for every reader: tree lines ask in each row.
let scale: number | null = null
let stopScale: (() => void) | null = null
const scaleReaders = new Set<() => void>()
function readScale(renderer: object, changed: () => void) {
  scaleReaders.add(changed)
  if (!stopScale) {
    try {
      stopScale = onWindowResize(renderer, (size) => {
        if (size.scaleFactor === scale) return
        scale = size.scaleFactor
        for (const reader of [...scaleReaders]) reader()
      })
    } catch { /* The stock addon has no observers; the scale stays unknown. */ }
  }
  return () => {
    scaleReaders.delete(changed)
    if (!scaleReaders.size) { stopScale?.(); stopScale = null }
  }
}

/** Device pixels per point, once the window has painted; null before that. */
export function useScaleFactor(): number | null {
  const renderer = useGpuixRequired()
  const subscribe = useCallback((changed: () => void) => readScale(renderer, changed), [renderer])
  return useSyncExternalStore(subscribe, () => scale, () => null)
}
