import type { StyleDesc } from '@gpuix/react'
import { Icon } from '../icons.tsx'
import { BACKDROP } from '../native/backdrop.ts'
import { BACKDROP_ALLOWED } from '../native/backdrop-material.ts'
import { WebCover } from '../native/WebCover.tsx'
import { alpha } from '../transcript/kit.tsx'
import { Label, useTheme } from '../ui.tsx'

/** What a pane looks like while it would take what is being dragged, a thread or files: its content frosts under an accent edge, and one short label says what a drop does. */
export function DropSurface({ icon, label, style, testId }: { icon: string; label: string; style: StyleDesc; testId?: string }) {
  const t = useTheme()
  const focus = t.v('--color-border-focus'), accent = t.v('--color-background-accent')
  return (
    <div backdrop={BACKDROP_ALLOWED ? BACKDROP.drop : undefined} testId={testId} style={{ position: 'absolute', borderRadius: 10, borderWidth: 1, borderColor: alpha(focus, .64), backgroundColor: alpha(t.surface, .38), boxShadow: { offsetX: 0, offsetY: 12, blurRadius: 36, spreadRadius: 0, color: 'rgba(0,0,0,.12)' }, display: 'flex', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none', ...style }}>
      {/* GPUIX chooses backgroundColor over background; paint the gradient separately. */}
      <div style={{ position: 'absolute', left: 0, top: 0, width: '100%', height: '100%', borderRadius: 10, pointerEvents: 'none', background: { type: 'linear-gradient', angle: 180, stops: [{ color: alpha(accent, .18), position: 0 }, { color: alpha(accent, .08), position: 1 }] } }} />
      {/* A page in the pane is a native view above this drawing: the label is cut out of it. */}
      <WebCover radius={8}>
        <div backdrop={BACKDROP_ALLOWED ? BACKDROP.dropLabel : undefined} style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 8, borderRadius: 8, borderWidth: 1, borderColor: alpha(focus, .42), backgroundColor: alpha(t.popover, .88), pointerEvents: 'none' }}>
          <Icon source={icon} size={16} color={t.text} />
          <Label color={t.text} size={12} weight={500}>{label}</Label>
        </div>
      </WebCover>
    </div>
  )
}
