import type { ReactNode } from 'react'
import { useWebOcclusion, WebLayer } from './web-occlusion.ts'

/**
 * The content of an `<anchored>` layer. Pages and videos are native views above Kybern's own drawing, so a layer that doesn't
 * say where it is ends up behind them. `PopupLayer` (`composer/Menu.tsx`) does this itself.
 */
export function WebCover({ radius = 0, dim = 0, top = false, children }: { radius?: number; dim?: number; top?: boolean; children: ReactNode }) {
  const web = useWebOcclusion(undefined, radius, dim, false, top)
  return <div testId={web.id} style={{ display: 'flex' }}><WebLayer.Provider value={web.layer}>{children}</WebLayer.Provider></div>
}
