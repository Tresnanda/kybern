// A group on the page: radius 13 (`RADIUS.xl`), padding 14, 10 between its parts, on a step of ink and with no edge. A status colours
// the glyph inside it, never the card, so a pane never fills with amber or red. Under Increase contrast it gets an edge.
import type { StyleDesc } from '@gpuix/react'
import type { ReactNode } from 'react'
import { useTheme } from '../ui.tsx'
import { RADIUS } from './controls.ts'

export function Card({ children, testId, style }: { children: ReactNode; testId?: string; style?: StyleDesc }) {
  const t = useTheme()
  const fill = t.variant === 'dark' ? 'rgba(252, 252, 252, 0.045)' : 'rgba(13, 13, 13, 0.03)'
  return <div testId={testId} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, gap: 10, padding: t.contrast ? 13 : 14, borderRadius: RADIUS.xl, ...(t.contrast ? { borderWidth: 1, borderColor: t.cardEdge } : {}), backgroundColor: fill, ...style }}>{children}</div>
}
