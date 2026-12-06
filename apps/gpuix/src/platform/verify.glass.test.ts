// Display-free pieces of `verify.glass.ts`: the black/white compositing, the luminance sampling and the sample-point math.
import { describe, expect, test } from 'bun:test'
import { parseCss, stack } from '../../perf/glass/pixels.ts'
import { stack as themeStack } from '../theme.ts'

describe('stacking fills', () => {
  test('matches theme.ts stack()', () => {
    // parseCss quantizes alpha to 1/255, so the two agree to within a unit.
    const s = stack(parseCss('rgba(255, 255, 255, 0.045)'), parseCss('rgba(20, 20, 20, 0.9)'))
    const ref = parseCss(themeStack('rgba(255, 255, 255, 0.045)', 'rgba(20, 20, 20, 0.9)'))
    for (let i = 0; i < 4; i++) expect(Math.abs(s[i]! - ref[i]!)).toBeLessThanOrEqual(1)
    expect(s[3] / 255).toBeCloseTo(0.045 + 0.9 * 0.955, 2)
  })
})

