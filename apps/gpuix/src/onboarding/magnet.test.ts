import { describe, expect, test } from 'bun:test'
import { distanceOutside, springStep } from './magnet.ts'

const button = { x: 100, y: 100, width: 160, height: 44 }

describe('magnet reach', () => {
  test('inside the button is distance 0, outside is the straight distance to its edge', () => {
    expect(distanceOutside(button, 150, 120)).toBe(0)
    expect(distanceOutside(button, 90, 120)).toBe(10)
    expect(distanceOutside(button, 270, 120)).toBe(10)
    expect(distanceOutside(button, 90, 90)).toBeCloseTo(Math.hypot(10, 10))
  })
})

describe('magnet spring', () => {
  const settle = (from: number, to: number) => {
    let value = from, velocity = 0, steps = 0, peak = from
    while (steps < 600 && (Math.abs(value - to) > 0.02 || Math.abs(velocity) > 0.05)) { [value, velocity] = springStep(value, velocity, to, 1 / 60); peak = Math.max(peak, value); steps++ }
    return { value, steps, peak }
  }
  test('critically damped: arrives without overshoot, in under a second', () => {
    const { steps, peak } = settle(0, 6)
    expect(peak).toBeLessThanOrEqual(6.02)
    expect(steps).toBeLessThan(60)
  })
})

describe('when the magnet is off', () => {
  const renderer = { setSubtreeTranslation() {} }
})
