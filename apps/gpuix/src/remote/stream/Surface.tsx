// Where a stream's web view is. It is moved, never made or thrown away here (`stream.ts`).
import { useEffect, useRef, useState } from 'react'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { wakePointer } from '../../native/fileDrag.ts'
import { observeElementBounds, type ElementBoundsEvent } from '../../native/layout.ts'
import { useWebLayer } from '../../native/web-occlusion.ts'
import { WebSurface } from '../../native/WebSurface.tsx'
import { webHost } from '../../native/webview.ts'
import { streamOf } from './stream.ts'

/** Fills a box of `width` x `height`. With `still` the web view goes and that picture stands in: on macOS and Windows a web view is
 *  over everything the app draws, so nothing could be said on it. */
export function StreamSurface({ id, width, height, radius = 0, still }: { id: string; width: number; height: number; radius?: number; still?: string | true }) {
  const renderer = useGpuixRequired(), layer = useWebLayer()
  const [node, setNode] = useState<PublicInstance | null>(null)
  const live = !still
  const last = useRef<ElementBoundsEvent | null>(null)
  useEffect(() => {
    if (!node || !live) return
    const place = () => {
      const { rect, clippedRect: clip, roundedClips } = last.current ?? {}
      if (!rect || !clip) return webHost.hide(id)
      webHost.place(id, rect, clip, { width: rect.width, height: rect.height, scale: 1, left: 0, top: 0, radius, roundedClips }, true, layer)
    }
    const stop = observeElementBounds(renderer, node.id, (bounds) => { last.current = bounds; place() })
    // A web view that was just made has no place yet.
    const made = webHost.subscribe((event) => { if (event.id === id && (event.type === 'created' || event.type === 'loaded')) place() })
    return () => { stop(); made(); webHost.hide(id) }
  }, [renderer, node, live, id, radius, layer])
  return <div
    ref={setNode} testId="stream-surface"
    onFileDragChange={(event) => wakePointer(renderer, event)}
    onFileDrop={(event) => { if (event.paths?.length) streamOf(id)?.drop(event.paths) }}
    style={{ position: 'relative', display: 'flex', width, height, flexShrink: 0 }}
  >
    {live ? <WebSurface id={id} /> : typeof still === 'string' && <img src={still} alt="" objectFit="fill" style={{ width, height, pointerEvents: 'none' }} />}
  </div>
}
