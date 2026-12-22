// Tone words an agent may use, mapped onto the kit's tones (`kit/tone.ts`) and the theme's inks. A colour is always one
// of these: blocks never carry a hex value.
//
// A tone is three colours. As a mark (an icon, a meter's fill) it is the kit's. As small text it is a step darker in light,
// where the kit's green and amber sit near 3:1. In a `Drawing`, where it covers area, it takes the charts' clearer hues: the
// kit's amber reads as brown once it fills a shape.
import { toneColor } from '../../kit/tone.ts'
import type { Theme } from '../../theme.ts'
import { ink as alphaInk } from '../../ui.tsx'
import { seriesColor } from './context.tsx'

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
    case 'accent': case 'info': return t.link
    case 'neutral': return toneColor(t, 'neutral')
    default: return toneColor(t, ink)
  }
}

const TEXT_TONE = {
  light: { success: '#007a33', warning: '#a14a00', danger: '#c42520' },
  dark: { success: '#3ecf80', warning: '#f5b44a', danger: '#ff7a72' },
} as const
/** A tone set as text (4.5:1 on the page and on its own wash). */
export function textColor(t: Theme, ink: UiInk): string {
  return ink === 'success' || ink === 'warning' || ink === 'danger' ? TEXT_TONE[t.variant][ink] : ink === 'neutral' || ink === 'faint' ? t.textSecondary : inkColor(t, ink)
}

const DRAW_TONE = {
  light: { success: '#12a150', warning: '#f28a00', danger: '#e5484d' },
  dark: { success: '#2fbf71', warning: '#f5a524', danger: '#f2555a' },
} as const
/** A tone as a drawing's fill or stroke. */
export function drawColor(t: Theme, ink: UiInk): string {
  // The quiet one: axes, tracks, whatever the drawing is not about.
  if (ink === 'neutral') return alphaInk(t, t.contrast ? 0.5 : 0.24)
  if (t.contrast) return ink === 'success' || ink === 'warning' || ink === 'danger' ? textColor(t, ink) : inkColor(t, ink)
  if (ink === 'accent' || ink === 'info') return seriesColor(t, 0)
  return ink === 'success' || ink === 'warning' || ink === 'danger' ? DRAW_TONE[t.variant][ink] : inkColor(t, ink)
}
