// A card at the window's top right that asks for a decision without stopping the work (an account offer, a device that wants in):
// the toast's material, a step larger. One at a time; `show` plays its way in and out.
import { useEffect, useState, type ReactNode } from 'react'
import { surfaceShadow } from '../composer/Menu.tsx'
import { enterTransform, fadeTransform } from '../motion/kit.tsx'
import { Presence } from '../motion/Presence.tsx'
import { useNativeWindowSize } from '../native/layout-hooks.ts'
import { WebCover } from '../native/WebCover.tsx'
import { frostBackdrop, useGlass } from '../platform/glass.ts'
import { Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { RADIUS } from './controls.ts'

const LAYER_BACKING = { blur: 0 }

export function CornerLayer({ show, children }: { show: boolean; children: ReactNode }) {
  // Resize events, not a poll: this stays mounted all session, and a polled read is a waited bridge call every 500 ms.
  const size = useNativeWindowSize()
  const [present, setPresent] = useState(show)
  useEffect(() => { if (show) setPresent(true) }, [show])
  if (!show && !present) return null
  // The layer takes the card's radius and no blur of its own, as the toasts' layers do: without it the corners paint black.
  // Below the large picture and video (4): it dims with the rest of the window behind them.
  return <anchored position={{ x: size.width - 12, y: 54 }} anchor="topRight" fit="snap" snapMargin={8} deferred priority={3} occlude={show} backdrop={LAYER_BACKING} style={{ borderRadius: RADIUS.xl }}>
    <WebCover stack="card" radius={RADIUS.xl}><Presence show={show} enter={REDUCED_MOTION ? fadeTransform() : { ...enterTransform('panel')!, initial: { opacity: 0, translateY: -8 } }} exit={{ to: { opacity: 0, translateY: -8 }, duration: 0.15 }} onGone={() => setPresent(false)}>
      {children}
    </Presence></WebCover>
  </anchored>
}

export function CornerCard({ title, body, testId, children }: { title: string; body?: string; testId?: string; children: ReactNode }) {
  const t = useTheme()
  const g = useGlass()
  return <div testId={testId} role="status" aria-label={title} backdrop={frostBackdrop(g, 'pills', RADIUS.xl)} style={{ display: 'flex', flexDirection: 'column', gap: 12, width: 340, padding: 14, borderRadius: RADIUS.xl, borderWidth: 1, borderColor: g.on ? g.frostRim : t.border, backgroundColor: g.on ? g.denseFloat : t.popover, ...(g.on ? {} : { boxShadow: surfaceShadow(t) }) }}>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <Label color={t.text} size={14} lineHeight={20} weight={600}>{title}</Label>
      {body && <Label color={t.textSecondary} size={13} lineHeight={19}>{body}</Label>}
    </div>
    {children}
  </div>
}
