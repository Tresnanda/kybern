// A block's `Image` whose URL was computed at run time (`uiImageAccess`) says where the picture comes from and loads on a tap, so a
// block cannot send what it knows to a server by drawing. A tap allows that URL for as long as the app runs.
import { useReducer } from 'react'
import { uiImageAccess, type UiImageAccess } from '../../../../packages/kybern-client/src/ui/images.ts'
import { useUi } from './render/context.tsx'

const allowed = new Set<string>()

/** How each source may load now, and what allows the ones that ask. */
export function usePictureAccess(): { access: (src: string) => UiImageAccess; allow: (src: string) => void } {
  const { source, interactive } = useUi()
  const [, update] = useReducer((n: number) => n + 1, 0)
  return {
    access: src => (allowed.has(src) ? { kind: 'load' } : uiImageAccess(src, source?.() ?? '')),
    allow: src => { if (interactive) { allowed.add(src); update() } },
  }
}
