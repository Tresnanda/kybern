import { describe, expect, test } from 'bun:test'
import type { SandboxSizeInfo } from '../../../../packages/kybern-client/src/types.ts'
import { chatSystemsAt, serviceWith, sizesFor, stepSystem, systemsAt } from './systems.ts'

const size = (id: string, cpus: number, gb: number): SandboxSizeInfo => ({ id, cpus, memory_mb: gb * 1024, price_micros_per_hour: 1 })

describe('systems', () => {
  test('there is nothing to choose until the feature is on', () => {
    expect(systemsAt('instabox')).toEqual([])
    expect(chatSystemsAt('boat')).toEqual([])
  })
  test('Android leaves out the sizes it can’t start on', () => {
    const sizes = [size('2x4', 2, 4), size('4x8', 4, 8), size('8x16', 8, 16)]
    expect(sizesFor('android', sizes).map((one) => one.id)).toEqual(['4x8', '8x16'])
    expect(sizesFor('standard', sizes)).toEqual(sizes)
    expect(serviceWith('android')).toBe('instabox')
  })
  test('arrow keys stop at the ends', () => {
    const systems = ['standard', 'omarchy', 't3os'] as const
    expect(stepSystem(systems, 'standard', 1)).toBe('omarchy')
    expect(stepSystem(systems, 'standard', -1)).toBeUndefined()
    expect(stepSystem(systems, 't3os', 1)).toBeUndefined()
  })
})
