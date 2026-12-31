// The machine glyph (design §5.2): a small OS-neutral monogram, the first letter of the machine's name on a neutral tile, so a
// list of threads is read by its titles. A single element, so a thread row stays one flex row (`native/README.md`,
// wrapper layout cost). With `name` the badge says the machine's full name in a tooltip (two machines can share a letter).
import type { MachineGlyph } from '../../../../packages/kybern-client/src/machineMerge.ts'
import { Tip } from '../nav/overlay.tsx'
import { ink, Label, useTheme } from '../ui.tsx'

export const SIZE = 14

export function MachineBadge({ glyph, size = SIZE, testId, name }: { glyph: MachineGlyph; size?: number; testId?: string; name?: string }) {
  const t = useTheme()
  // Two letters ("Sa") are set smaller so they stay inside the square.
  const letterSize = Math.round(size * (glyph.letter.length > 1 ? 0.5 : 0.66))
  const badge = (
    <div testId={testId} aria-label={name} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: size, height: size, borderRadius: 4, flexShrink: 0, backgroundColor: ink(t, t.variant === 'dark' ? 0.12 : 0.08) }}>
      <Label color={t.textSecondary} size={letterSize} weight={600} lineHeight={size} style={{ pointerEvents: 'none' }}>{glyph.letter}</Label>
    </div>
  )
  return name ? <Tip label={name} size={size}>{badge}</Tip> : badge
}
