import type { ReactNode } from 'react'
import { useWebOcclusion, WebLayer, type WebStack } from './web-occlusion.ts'

/**
 * The content of an `<anchored>` layer. Pages and videos are native views above Kybern's own drawing, so a layer that doesn't
 * say where it is ends up behind them. `PopupLayer` (`composer/Menu.tsx`) does this itself.
 */
export function WebCover({ radius = 0, dim = 0, stack, children }: { radius?: number; dim?: number; stack?: WebStack; children: ReactNode }) {
  const web = useWebOcclusion(undefined, radius, dim, false, stack)
  return <div testId={web.id} style={{ display: 'flex' }}><WebLayer.Provider value={web.layer}>{children}</WebLayer.Provider></div>
}
