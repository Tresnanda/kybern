// The control system's tokens (ADE-55, Direction C "Tinted state"): the radius, height and spacing scales every control
// reads, and the colour tokens of the control fills. Spec: `.kybern-artifacts/ade-55-design/spec.md` §1, §5.
//
// The commit action is the accent, one per surface, with links and focus the only other places it appears. Every selection, switch
// and progress bar is a step of ink. Neutrals are ink alphas, so a control composites on any surface, including whole-window glass (`platform/glass.ts` rule),
// and the dark column serves Solid dark and glass alike. Nothing outside this file hard-codes 8/10/14 or 28/32.
import { ACCENT } from '../shared/lib/kit/theme/theme.logic.ts'
import type { Theme } from '../theme.ts'
import { useTheme } from '../ui.tsx'

/** Radius scale. `field` and `check` are named uses of `md`/`xs`; the segmented track is thumb + 2 (concentric). */
export const RADIUS = { xs: 5, sm: 8, md: 9, lg: 11, xl: 13, field: 9, check: 5, kbd: 5, pill: 999, segTrack: 11, segThumb: 9 } as const

/** Control heights: xs 20 (kbd 18), sm 24 rows and token chips, md 28 default, lg 32 dialogs, xl 36 (composer Send is 32). */
export const HEIGHT = { xs: 20, sm: 24, md: 28, lg: 32, xl: 36 } as const

/** The 4 pt grid (2, 4, 6, 8, 12, 16, 20, 24, 32). */
export const SPACE = { px: 1, xxs: 2, xs: 4, sm: 6, md: 8, lg: 12, xl: 16, xxl: 20, huge: 24, max: 32 } as const

export type ControlSize = 'sm' | 'md' | 'lg'

/** Per-size geometry of buttons, selects, chips and fields: height, inline padding, label and glyph size, glyph-to-label gap. */
export const CONTROL = {
  sm: { height: HEIGHT.sm, padX: 8, iconPad: 6, font: 12, line: 16, glyph: 14, iconOnly: 14, gap: 4, radius: RADIUS.sm },
  md: { height: HEIGHT.md, padX: 12, iconPad: 10, font: 13, line: 18, glyph: 14, iconOnly: 16, gap: 6, radius: RADIUS.md },
  lg: { height: HEIGHT.lg, padX: 14, iconPad: 12, font: 14, line: 20, glyph: 16, iconOnly: 16, gap: 6, radius: RADIUS.lg },
} as const satisfies Record<ControlSize, unknown>

const INK = { dark: [252, 252, 252], light: [13, 13, 13] } as const
const ACC = { dark: [111, 151, 232], light: [47, 98, 204] } as const
const rgba = (c: readonly number[], a: number) => `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${a})`

/** The colour tokens of Direction C for one variant. */
export interface Controls {
  /** `ink(a)` and `acc(a)`: the ink and accent at an alpha. */
  ink: (a: number) => string
  acc: (a: number) => string
  accent: string
  /** The accent-tinted label colour (primary label, selected segment, active toolbar glyph). */
  accentFg: string
  primary: { bg: string; hover: string; press: string; fg: string }
  secondary: { bg: string; hover: string; press: string; fg: string }
  ghost: { fg: string; hover: string; press: string }
  destructive: { bg: string; hover: string; press: string; fg: string }
  /** The label colour of a `danger` secondary or ghost button. */
  danger: string
  disabled: { bg: string; fg: string }
  /** The focus ring: 2 px of the accent, outside the shape. */
  focus: string
  field: { bg: string; hover: string; focusWash: string; invalid: string; invalidRing: string }
  chip: { bg: string; hover: string; open: string; selBg: string; selFg: string }
  token: { bg: string }
  segmented: { track: string; thumb: string; selFg: string }
  check: { edge: string; hoverEdge: string; on: string; tick: string }
  /** The quiet checkbox and segmented control of Tasks and Notes (spec §3.3, Linear style): an ink fill, never tinted. */
  neutral: { checkOn: string; checkTick: string; thumb: string; selFg: string }
  radio: { dot: string }
  iconButton: { activeBg: string; activeFg: string }
  send: { bg: string; fg: string }
  /** A selected `RadioRow` / question option. */
  optionSelected: string
  kbd: { edge: string; fg: string }
  /** The quiet property picker's hover fill (Tasks, Notes; neutral ink, never tinted). */
  prop: { hover: string }
  slider: { fill: string; track: string }
  /** `thumb`: the knob while on; off it is white. */
  switch: { on: string; off: string; thumb: string }
}

const cache = new WeakMap<Theme, Controls>()

export function controlsFor(t: Theme): Controls {
  let c = cache.get(t)
  if (c) return c
  const light = t.variant === 'light'
  const ink = (a: number) => rgba(INK[t.variant], a)
  const acc = (a: number) => rgba(ACC[t.variant], a)
  const { fill, text: accentFg } = ACCENT[t.variant]
  // The one coloured fill: a darker step under the pointer in light, a brighter one in dark.
  const main = light ? { bg: fill, hover: '#2857b8', press: '#214a9e', fg: '#ffffff' } : { bg: fill, hover: '#3c6ed9', press: '#2c5abb', fg: '#ffffff' }
  /** On, chosen, filled: ink itself, so state never competes with the main action's colour. */
  const solid = light ? '#1c1c1e' : '#ececee', onSolid = light ? '#ffffff' : '#141415'
  c = {
    ink, acc,
    accent: fill,
    accentFg,
    primary: main,
    secondary: { bg: ink(light ? 0.05 : 0.075), hover: ink(light ? 0.08 : 0.105), press: ink(light ? 0.1 : 0.06), fg: t.text },
    ghost: { fg: t.textSecondary, hover: ink(0.06), press: ink(0.09) },
    destructive: { bg: '#d13438', hover: '#dc4549', press: '#b92b2f', fg: '#ffffff' },
    danger: light ? '#c42520' : '#ff8a83',
    disabled: { bg: ink(0.035), fg: t.textTertiary },
    focus: acc(0.85),
    field: { bg: ink(light ? 0.04 : 0.06), hover: ink(0.1), focusWash: ink(light ? 0.02 : 0.03), invalid: '#e02e2a', invalidRing: 'rgba(224, 46, 42, 0.18)' },
    chip: { bg: ink(light ? 0.045 : 0.06), hover: ink(light ? 0.075 : 0.09), open: ink(0.11), selBg: ink(light ? 0.1 : 0.14), selFg: t.text },
    token: { bg: ink(light ? 0.06 : 0.08) },
    segmented: { track: ink(light ? 0.05 : 0.06), thumb: light ? (t.scope === 'window' ? 'rgba(255, 255, 255, 0.72)' : '#ffffff') : ink(0.12), selFg: t.text },
    check: { edge: ink(0.26), hoverEdge: t.textSecondary, on: solid, tick: onSolid },
    neutral: {
      checkOn: solid, checkTick: onSolid,
      // Light: a raised white thumb (translucent on glass, spec §4.4); dark: one ink step over the track.
      thumb: light ? (t.scope === 'window' ? 'rgba(255, 255, 255, 0.72)' : '#ffffff') : ink(0.12), selFg: t.text,
    },
    radio: { dot: onSolid },
    iconButton: { activeBg: ink(light ? 0.07 : 0.1), activeFg: t.text },
    send: { bg: main.bg, fg: main.fg },
    optionSelected: ink(light ? 0.06 : 0.09),
    kbd: { edge: ink(0.14), fg: t.textSecondary },
    prop: { hover: ink(0.06) },
    slider: { fill: light ? solid : ink(0.55), track: ink(0.12) },
    switch: { on: solid, thumb: onSolid, off: light ? '#d4d4d6' : '#3a3a3d' },
  }
  cache.set(t, c)
  return c
}

/** The control tokens for the active theme (a stable object per theme, so readers do not render again). */
export const useControls = (): Controls => controlsFor(useTheme())
