// A sandbox service's own logo on the shared app-icon tile (the shape and light of `kit/AgentTile.tsx`). Each mark keeps the
// ground it was drawn for in both themes: Boat's blue on a light tile, instabox's white on a black one with a hairline edge.
// The marks are files in `assets/sandboxes/`, never fetched. A service this version hasn't heard of shows its first letter.
import boat from '../assets/sandboxes/boat.svg' with { type: 'text' }
import instabox from '../assets/sandboxes/instabox.svg' with { type: 'text' }
import { sandboxServiceName } from '../../../../packages/kybern-client/src/sandboxes.ts'
import { AgentTile } from '../kit/AgentTile.tsx'

const MARKS: Readonly<Record<string, { svg: string; ink: string; top: string; bottom: string; dark: boolean; scale: number }>> = {
  boat: { svg: boat as unknown as string, ink: '#263FA9', top: '#ffffff', bottom: '#eef0f6', dark: false, scale: 0.6 },
  instabox: { svg: instabox as unknown as string, ink: '#ffffff', top: '#1f1f21', bottom: '#000000', dark: true, scale: 0.82 },
}

export function ServiceTile({ service, size = 40, testId }: { service: string; size?: number; testId?: string }) {
  const name = sandboxServiceName(service)
  const mark = Object.hasOwn(MARKS, service) ? MARKS[service]! : null
  if (!mark) return <AgentTile name={name} size={size} testId={testId} />
  // Beside a line of text the mark takes more of the tile, or it is only a speck.
  const glyph = Math.round(size * (size < 20 ? Math.max(mark.scale, 0.76) : mark.scale))
  return (
    <div
      testId={testId}
      aria-label={name}
      style={{
        width: size,
        height: size,
        flexShrink: 0,
        borderRadius: Math.round(size * 0.26),
        borderWidth: 1,
        borderColor: mark.dark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(0, 0, 0, 0.09)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: { type: 'linear-gradient', angle: 180, stops: [{ color: mark.top, position: 0 }, { color: mark.bottom, position: 1 }] },
        ...(size >= 24 ? { boxShadow: { offsetX: 0, offsetY: 1, blurRadius: 2, spreadRadius: 0, color: 'rgba(0, 0, 0, 0.12)' } } : {}),
        pointerEvents: 'none',
      }}
    >
      <svg source={mark.svg} style={{ width: glyph, height: glyph, flexShrink: 0, color: mark.ink }} />
    </div>
  )
}
