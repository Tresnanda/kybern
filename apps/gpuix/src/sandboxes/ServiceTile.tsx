// A sandbox service's own logo on the shared app-icon tile (the shape and light of `kit/AgentTile.tsx`). Each mark keeps the
// ground it was drawn for in both themes: Boat's blue on a light tile, instabox's white on a black one with a hairline edge.
// The marks are files in `assets/sandboxes/`, never fetched. A service this version hasn't heard of shows its first letter.
import boat from '../assets/sandboxes/boat.svg' with { type: 'text' }
import instabox from '../assets/sandboxes/instabox.svg' with { type: 'text' }
import kybern from '../assets/sandboxes/kybern.svg' with { type: 'text' }
import { sandboxServiceName } from '../../../../packages/kybern-client/src/sandboxes.ts'
import { AgentTile } from '../kit/AgentTile.tsx'

interface Mark { svg: string; ink: string; top: string; bottom: string; dark: boolean; scale: number }
const MARKS: Readonly<Record<string, Mark>> = {
  boat: { svg: boat as unknown as string, ink: '#263FA9', top: '#ffffff', bottom: '#eef0f6', dark: false, scale: 0.6 },
  instabox: { svg: instabox as unknown as string, ink: '#ffffff', top: '#1f1f21', bottom: '#000000', dark: true, scale: 0.82 },
}

const KYBERN: Mark = { svg: kybern as unknown as string, ink: '#000000', top: '#ffffff', bottom: '#f1f1f2', dark: false, scale: 0.76 }

export function ServiceTile({ service, size = 40, testId }: { service: string; size?: number; testId?: string }) {
  const name = sandboxServiceName(service)
  const mark = Object.hasOwn(MARKS, service) ? MARKS[service]! : null
  return mark ? <MarkTile mark={mark} name={name} size={size} testId={testId} /> : <AgentTile name={name} size={size} testId={testId} />
}

/** Whose sign-in an agent uses, beside its name: the service's, or Kybern's. */
export const SignInMark = ({ service, testId }: { service?: string | undefined; testId?: string }) =>
  service ? <ServiceTile service={service} size={16} testId={testId} /> : <MarkTile mark={KYBERN} name="Kybern" size={16} testId={testId} />

function MarkTile({ mark, name, size, testId }: { mark: Mark; name: string; size: number; testId?: string | undefined }) {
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
