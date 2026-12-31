import { createContext, useContext, useLayoutEffect, useState } from 'react'
import { useGpuixRequired } from '@gpuix/react'
import { observeElementBounds } from './layout.ts'
import { webHost } from './webview.ts'

// Child web surfaces in a modal belong above that modal's backing, while
// ordinary document surfaces are cut out beneath every GPUI popup.
export const WebLayer = createContext(0)
export const useWebLayer = () => useContext(WebLayer)
/** Where a layer stands among pages and videos. What is in the window itself (a reply, the dock) is at 0. `floating`: a small
 * player over the window, and `card` over that; both under every menu and dialog, whichever opened first. `opened`: over what
 * opened before it. `notice`: over all of them. */
export type WebStack = 'floating' | 'card' | 'opened' | 'notice'
const FLOATING = 1, CARD = 2, NOTICE = 1_000_000
let nextLayer = 100
export function useWebOcclusion(testId?: string, radius = 0, dim = 0, inputOnly = false, stack: WebStack = 'opened') {
  const renderer = useGpuixRequired()
  const [layer] = useState(() => ++nextLayer)
  const order = stack === 'floating' ? FLOATING : stack === 'card' ? CARD : stack === 'notice' ? NOTICE + layer : layer
  const id = testId ?? `web-occlusion-${layer}`
  useLayoutEffect(() => {
    const stop = observeElementBounds(renderer, { testId: id }, event => webHost.occlusion(layer, event.clippedRect, radius, dim, order, inputOnly))
    return () => { stop(); webHost.occlusion(layer, null) }
  }, [renderer, id, layer, order, radius, dim, inputOnly])
  return { id, layer: order }
}
