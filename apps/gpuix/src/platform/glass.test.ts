import { describe, expect, test } from 'bun:test'
import { THEMES, materialFor, themeFor } from '../theme.ts'
import { FROST_CLASSES, parseFrostClasses, type ThemeVariant } from './translucency.ts'
import { frostFill, raisedFill, raisedRim, wash } from './glass.ts'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const window = (variant: ThemeVariant, surface: number | null = null) => materialFor(variant, 'window', 90, 90, surface).glass
const solid = (variant: ThemeVariant) => materialFor(variant, 'none', 100).glass
const sidebar = (variant: ThemeVariant) => materialFor(variant, 'sidebar', 90).glass

describe('Solid and Sidebar only return the call site\'s own fill', () => {
  for (const [name, glass] of [['Solid', solid], ['Sidebar only', sidebar]] as const) for (const variant of ['dark', 'light'] as const) {
    test(`${name} ${variant}`, () => {
      const g = glass(variant)
      expect(g.on).toBe(false)
      expect(raisedFill(g, '#123456')).toBe('#123456')
      expect(raisedFill(g, '#123456', true)).toBe('#123456')
      expect(raisedRim(g, '#654321')).toBe('#654321')
      expect(frostFill(g, 'composer', '#abcdef')).toBe('#abcdef')
      expect(frostFill(g, 'menus', '#abcdef', 'frostMenu')).toBe('#abcdef')
      expect(g.highlight).toBe('')
      expect(g.frostHighlight).toBe('')
      const t = themeFor(variant, name === 'Solid' ? 'none' : 'sidebar', false, false)
      expect(wash(t, g, 0.05)).toMatch(/^rgba\(\d+, \d+, \d+, 1\)$/)
    })
  }
})

describe('frost classes (KYBERN_GLASS_FROST)', () => {
  test('none, all and a comma list; unknown names are ignored', () => {
    expect([...parseFrostClasses('none')]).toEqual([])
    expect([...parseFrostClasses('all')].sort()).toEqual([...FROST_CLASSES].sort())
    expect([...parseFrostClasses('composer, pills')].sort()).toEqual(['composer', 'pills'])
    expect([...parseFrostClasses('menus,bogus')]).toEqual(['menus'])
    expect([...parseFrostClasses(' ALL ')].sort()).toEqual([...FROST_CLASSES].sort())
  })
})

describe('content wells and floating cards (ADE-56)', () => {
  const alphaOf = (css: string) => Number(css.match(/[\d.]+/g)![3] ?? 1)
  for (const variant of ['dark', 'light'] as const) {
    test(`${variant}: the code well is a translucent tint on whole-window glass and the desktop's fill elsewhere`, () => {
      const glass = themeFor(variant, 'window', false, false).codeSurface
      expect(alphaOf(glass)).toBeLessThan(0.5)
      for (const scope of ['none', 'sidebar'] as const) expect(themeFor(variant, scope, false, false).codeSurface).toBe(THEMES[variant].codeSurface)
    })
  }
})

// ADE-71: the `@ $ /` completion list rendered through the raw floating layer and stayed an opaque slab on glass. Every
// floating surface goes through `PopupLayer` (composer/Menu.tsx), which frosts on glass.
test('only PopupLayer uses the raw floating layer', () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const users = [...new Bun.Glob('**/*.{ts,tsx}').scanSync(root)].map(file => file.replaceAll('\\', '/'))
    .filter(file => !file.includes('.test.') && readFileSync(join(root, file), 'utf8').includes('@gpuix/react/floating'))
  expect(users).toEqual(['composer/Menu.tsx'])
}, 30_000)
