// A block's `Image` whose URL was computed at run time (`uiImageAccess`): it says where the picture comes from and loads on
// a tap, so a block cannot send what it knows to a server by drawing. A tap allows that URL for as long as the app runs.
import { useState, type ReactNode } from 'react'
import { uiImageAccess } from '../../../../packages/kybern-client/src/ui/images.ts'
import { T } from '../transcript/glyphs.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { useUi } from './render/context.tsx'

const allowed = new Set<string>()

export function RemoteImageGate({ src, alt, children }: { src: string; alt: string; children: ReactNode }) {
  const t = useTheme()
  const { source, interactive } = useUi()
  const [, update] = useState(0)
  const access = uiImageAccess(src, source?.() ?? '')
  if (access.kind === 'load' || allowed.has(src)) return children
  if (access.kind === 'refused') return <Label color={t.textSecondary} size={13}>{alt || 'Image'}</Label>
  const load = () => { if (interactive) { allowed.add(src); update(n => n + 1) } }
  return <div testId="ui-image-ask" role="button" aria-label={`Load the image from ${access.host}`} tabIndex={0} onClick={load} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') load() }}
    style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 40, minWidth: 0, paddingLeft: 12, paddingRight: 12, borderRadius: 10, borderWidth: 1, borderColor: t.cardEdge,
      ...(interactive ? { cursor: 'pointer', hover: { backgroundColor: ink(t, 0.035) }, active: { backgroundColor: ink(t, 0.06) }, focusVisible: { outlineWidth: 2, outlineColor: t.link, outlineOffset: -2 } } : {}) }}>
    <svg source={T.image} style={{ width: 16, height: 16, flexShrink: 0, color: t.textSecondary }} />
    <Label color={t.textSecondary} size={13} truncate style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>{`${alt || 'Image'} from ${access.host}`}</Label>
    <Label color={t.text} size={13} weight={500} style={{ flexShrink: 0 }}>Load</Label>
  </div>
}
