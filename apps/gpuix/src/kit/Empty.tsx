// The desktop's `Empty` family (`components/kit/empty.tsx`): a centred empty state. `Empty` is the flex-1 column
// (gap 24, padding 48 at the app's window widths); `EmptyHeader` (max 384 px) runs `.t-stagger`: each child rises
// 12 px into place and fades in over 500 ms smooth-out from a 3 px blur, each child 70 ms after the one above (`--i` =
// its index; `Rise kind="stagger"`, paint-only). `EmptyMedia variant="icon"` is
// one quiet 28 px glyph, with no tile around it. `EmptyTitle` is 17/24 semibold, `EmptyDescription` 14/20 muted (4 px under a
// title), `EmptyContent` a 384 px column with 16 px gaps. Reduce Motion: no entrance (`.t-stagger > * { animation: none }`).
import type { StyleDesc } from '@gpuix/react'
import { Children, type ReactNode } from 'react'
import { Rise } from '../motion/kit.tsx'
import { Label, REDUCED_MOTION, useTheme } from '../ui.tsx'

export function Empty({ children, testId, style }: { children: ReactNode; testId?: string; style?: StyleDesc }) {
  return <div testId={testId} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 24, flexGrow: 1, minWidth: 0, padding: 48, ...style }}>{children}</div>
}

/** Plays the entrance on mount; `play={false}` renders at rest (content that was already there). */
export function EmptyHeader({ children, play = true, style }: { children: ReactNode; play?: boolean; style?: StyleDesc }) {
  const items = Children.toArray(children)
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', maxWidth: 384, ...style }}>
      {items.map((child, i) => <Rise key={i} kind="stagger" index={i} play={play && !REDUCED_MOTION} style={{ alignItems: 'center' }}>{child}</Rise>)}
    </div>
  )
}

export function EmptyMedia({ variant = 'default', icon, color, children }: { variant?: 'default' | 'icon'; /** Glyph source (28 px). */ icon?: string; /** The glyph's colour, where it names a kind of problem. */ color?: string; children?: ReactNode }) {
  const t = useTheme()
  if (variant === 'default') return <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, marginBottom: 24 }}>{children}</div>
  return (
    <div style={{ display: 'flex', width: 28, height: 28, alignItems: 'center', justifyContent: 'center', flexShrink: 0, marginBottom: 14 }}>
      {icon ? <svg source={icon} style={{ width: 28, height: 28, color: color ?? t.textTertiary, pointerEvents: 'none' }} /> : children}
    </div>
  )
}

export function EmptyTitle({ children }: { children: string }) {
  const t = useTheme()
  return <Label color={t.text} size={17} lineHeight={24} weight={600} style={{ textAlign: 'center' }}>{children}</Label>
}

export function EmptyDescription({ children, afterTitle = true }: { children: string; /** `[[data-slot=empty-title]+&]:mt-1`. */ afterTitle?: boolean }) {
  const t = useTheme()
  return <Label color={t.v('--muted-foreground')} size={14} lineHeight={20} style={{ textAlign: 'center', marginTop: afterTitle ? 4 : 0 }}>{children}</Label>
}

export function EmptyContent({ children, style }: { children: ReactNode; style?: StyleDesc }) {
  return <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 16, width: '100%', minWidth: 0, maxWidth: 384, ...style }}>{children}</div>
}
