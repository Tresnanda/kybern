// The desktop's colours for the parts of a block that are not a status. The phone draws the same roles from `hues.ts` in
// `packages/kybern-client`; here they sit in the family of the app's own accent (`theme.ts`), a step calmer. What an icon's hue
// is, and when a chart leaves one hue for many, stays with `hues.ts`.
import type { UiHue } from '../../../../../packages/kybern-client/src/ui/hues.ts'

type Variant = 'light' | 'dark'

/** An icon's glyph, at 3:1 or better on its own wash. */
export const HUES: Readonly<Record<Variant, Readonly<Record<UiHue, string>>>> = {
  light: { blue: '#3a62b8', teal: '#2c757a', green: '#37774b', amber: '#8c641d', orange: '#ad5b2b', red: '#b54646', violet: '#6757b0', pink: '#a24c79' },
  dark: { blue: '#9ab6ec', teal: '#82c3c5', green: '#89c79c', amber: '#dcb870', orange: '#e0a37f', red: '#e8968f', violet: '#b8adea', pink: '#dea3c0' },
}
export const HUE_WASH = { light: 0.1, dark: 0.14 } as const

/** Series one to three: steps of one hue. */
const STEPS = {
  light: [['#3a6ad0'], ['#2c55ad', '#7394dc'], ['#23458d', '#4f7ad6', '#8ea9e4']],
  dark: [['#7b9fe8'], ['#8fb0f0', '#4a6399'], ['#b0c7f5', '#6c90dc', '#3e5486']],
} as const
export const seriesStep = (variant: Variant, index: number, count: number): string | undefined => STEPS[variant][count - 1]?.[index]

const RING = {
  light: ['#2c55ad', '#4f7ad6', '#7f9fe2', '#a9bfec', '#c9d7f3', '#e0e7f5'],
  dark: ['#b0c7f5', '#8aaaec', '#6485cb', '#4b66a0', '#394d79', '#2c3a58'],
} as const
export const ringStep = (variant: Variant, index: number): string => RING[variant][Math.min(index, 5)]!

/** From four series on each takes a hue. Blue first, then hues that stay apart for colour-blind readers; every chart names its
 *  values in text as well. The last two are spares. */
export const SERIES = {
  light: ['#3a6ad0', '#d9743f', '#2f9c84', '#c3912f', '#c56a94', '#7763c9', '#7a7a7a', '#3f8f4c'],
  dark: ['#7b9fe8', '#dd8052', '#4db09a', '#cf9f48', '#d983a9', '#a496e0', '#9c9c9c', '#62b06e'],
} as const
