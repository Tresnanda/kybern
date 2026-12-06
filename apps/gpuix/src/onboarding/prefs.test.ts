import { describe, expect, test } from 'bun:test'
import { BLUR_MAX } from '../platform/translucency.ts'
import {
  arrowTarget,
  contentPatch,
  glideSteps,
  prefsLayout,
  splitStop,
  type SliderValues,
} from './prefsLayout.ts'

describe('prefsLayout', () => {
  test('cards fit their column exactly and the preview is 16:10', () => {
    for (const w of [900, 1100, 1440, 2000, 700]) {
      const l = prefsLayout(w)
      expect(l.card * 3 + 20).toBeLessThanOrEqual(l.left)
      expect(l.left - (l.card * 3 + 20)).toBeLessThan(3)
      expect(Math.abs(l.preview.width / l.preview.height - 1.6)).toBeLessThan(0.05)
    }
  })
})

describe('glideSteps', () => {
  const from: SliderValues = { sidebar: 90, content: 100, elements: 55, blur: 100 }
  const to: SliderValues = { sidebar: 85, content: 85, elements: 60, blur: 100 }
  test('ends exactly on the target, at most 12 steps, eased out', () => {
    const steps = glideSteps(from, to, 10)
    expect(steps.length).toBeLessThanOrEqual(10)
    expect(steps[steps.length - 1]).toEqual(to)
    expect(steps[0]!.content).toBeLessThan(100)
    expect(steps[0]!.content).toBeGreaterThan(to.content)
    // Eased out: the first step covers more than the last one.
    const travel = steps.map((s, i) => Math.abs(s.content - (i ? steps[i - 1]!.content : from.content)))
    expect(travel[0]!).toBeGreaterThanOrEqual(travel[travel.length - 1]!)
    expect(glideSteps(from, to, 99).length).toBeLessThanOrEqual(12)
  })
})

describe('contentPatch', () => {
  test('on Windows the whole window is Acrylic (a number) and the sidebar alone keeps Mica (null)', () => {
    expect(contentPatch(85, 'win32').blur).toBe(BLUR_MAX)
    expect(contentPatch(100, 'win32').blur).toBeNull()
  })
})

describe('splitStop', () => {
  test('the diagonal leans left lower down: the same box sits further right of the boundary, so its stop moves toward 0', () => {
    const low = splitStop({ width: 160, height: 100 }, { x: 40, y: 76, width: 100, height: 16 })
    const high = splitStop({ width: 160, height: 100 }, { x: 40, y: 8, width: 100, height: 16 })
    expect(low).toBeLessThan(high)
    expect(low).toBeLessThan(0.5)
  })
})

describe('arrowTarget', () => {
  test('arrows wrap in a group and other keys do nothing', () => {
    expect(arrowTarget('right', 2, 3)).toBe(0)
    expect(arrowTarget('left', 0, 3)).toBe(2)
    expect(arrowTarget('down', 1, 4, 'column')).toBe(2)
    expect(arrowTarget('right', 1, 4, 'column')).toBeNull()
    expect(arrowTarget('up', 1, 3, 'row')).toBeNull()
    expect(arrowTarget('a', 1, 3)).toBeNull()
  })
})
