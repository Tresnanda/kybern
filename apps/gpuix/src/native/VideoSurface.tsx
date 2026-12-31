// The picture of a playing video: GPUIX's `<videosurface>` (macOS and Windows) paints the player's frames where this element
// is, so it scrolls, clips and goes under menus like any image. A new frame re-renders nothing.
import type { Props } from '@gpuix/react'
import { webHost } from './webview.ts'

declare module '@gpuix/react/jsx-runtime' {
  namespace JSX {
    interface IntrinsicElements {
      /** `doc`: the id given to `webHost.createVideo`; `lib`: the companion that plays it (`webHost.videoLibrary`). */
      videosurface: Props & { doc: string; lib: string }
    }
  }
}

/** Fills its (positioned) parent. Nothing where the player is a check's stand-in. */
export function VideoSurface({ id, width, height, radius }: { id: string; width: number; height: number; radius: number }) {
  const lib = webHost.videoLibrary
  if (!lib) return null
  return <div testId="video-surface" style={{ position: 'absolute', left: 0, top: 0, width, height, borderRadius: radius, overflow: 'hidden', pointerEvents: 'none' }}>
    <videosurface doc={id} lib={lib} style={{ width, height }} />
  </div>
}
