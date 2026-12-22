// A block's `Image` whose URL was computed at run time (`uiImageAccess`): it says where the picture comes from and loads on
// a tap, so a block cannot send what it knows to a server by drawing. A tap allows that URL for as long as the app runs.
import { useState, type ReactNode } from 'react'
import { uiImageAccess } from '../../../../packages/kybern-client/src/ui/images.ts'
import { T } from '../transcript/glyphs.ts'
import { Label, useTheme } from '../ui.tsx'
import { useUi } from './render/context.tsx'
import { rowCorners, Surface, SURFACE, useRowStates } from './render/surface.tsx'

const allowed = new Set<string>()

export function RemoteImageGate({ src, alt, children }: { src: string; alt: string; children: ReactNode }) {
  const t = useTheme()
  const { source, interactive } = useUi()
  const states = useRowStates(interactive)
  const [, update] = useState(0)
  const access = uiImageAccess(src, source?.() ?? '')
  if (access.kind === 'load' || allowed.has(src)) return children
  if (access.kind === 'refused') return <Label color={t.textSecondary} size={13}>{alt || 'Image'}</Label>
  const load = () => { if (interactive) { allowed.add(src); update(n => n + 1) } }
  return <Surface>
    <div testId="ui-image-ask" role="button" aria-label={`Load the image from ${access.host}`} tabIndex={0} onClick={load} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') load() }}
      style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 44, minWidth: 0, paddingLeft: SURFACE.padX, paddingRight: SURFACE.padX, ...rowCorners(true, true), ...states }}>
      <svg source={T.image} style={{ width: 16, height: 16, flexShrink: 0, color: t.textSecondary }} />
      <Label color={t.textSecondary} size={14} lineHeight={20} truncate style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>{`${alt || 'Image'} from ${access.host}`}</Label>
      <Label color={t.text} size={13} weight={500} style={{ flexShrink: 0 }}>Load</Label>
    </div>
  </Surface>
}
