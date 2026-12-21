// Tone words an agent may use, mapped onto the kit's tones (`kit/tone.ts`) and the theme's inks. A colour is always one
// of these: blocks never carry a hex value.
import { toneColor } from '../../kit/tone.ts'
import type { Theme } from '../../theme.ts'

export const TONES = ['neutral', 'info', 'success', 'warning', 'danger', 'accent'] as const
export type UiTone = (typeof TONES)[number]

/** Inks for text and strokes, plus the tones. `ink` is the text colour. */
export const INKS = ['ink', 'muted', 'faint', ...TONES] as const
export type UiInk = (typeof INKS)[number]

export function inkColor(t: Theme, ink: UiInk): string {
  switch (ink) {
    case 'ink': return t.text
    case 'muted': return t.textSecondary
    case 'faint': return t.textTertiary
    case 'accent': return t.link
    case 'neutral': return toneColor(t, 'neutral')
    default: return toneColor(t, ink)
  }
}

/** A tone as a kit `Tone` (accent reads as info). */
export const kitTone = (tone: UiTone) => (tone === 'accent' ? 'info' : tone)
