import { expect, test } from 'bun:test'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { THEMES } from '../theme.ts'
import { pressFill } from './motion.ts'

const native = PATCHED_NATIVE ? test : test.skip

test('pressFill strengthens a washed fill so a held row is visibly different in both themes', () => {
  const dark = THEMES.dark, light = THEMES.light
  // The sidebar's hover washes are ~4 % alpha white/black: ×1.08 / ×0.96 on their RGB would change nothing visible.
  expect(pressFill(dark, dark.v('--sidebar-accent'))).toBe('rgba(252, 252, 252, 0.086)')
  expect(pressFill(light, light.v('--sidebar-accent'))).toBe('rgba(13, 13, 13, 0.088)')
  expect(pressFill(dark, 'rgba(0, 0, 0, 0.6)')).toBe('rgba(0, 0, 0, 1)')
})

test('pressFill darkens an opaque fill like brightness(0.96) and lightens it like 1.08 in the dark theme; unparseable input is kept', () => {
  expect(pressFill(THEMES.light, '#808080')).toBe('rgba(123, 123, 123, 1)')
  expect(pressFill(THEMES.dark, 'rgb(100, 100, 100)')).toBe('rgba(108, 108, 108, 1)')
  expect(pressFill(THEMES.dark, 'var(--x)')).toBe('var(--x)')
})

