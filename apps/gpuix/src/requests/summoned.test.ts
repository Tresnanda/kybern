import { describe, expect, test } from 'bun:test'
import { isStale } from './progress.ts'




describe('summoned cards', () => {

  test('drops a progress update older than the one kept', () => {
    expect(isStale(undefined, { updated_at: '2026-10-23T00:00:00Z' })).toBe(false)
    expect(isStale({ updated_at: '2026-10-23T00:00:02Z' }, { updated_at: '2026-10-23T00:00:01Z' })).toBe(true)
    expect(isStale({ updated_at: '2026-10-23T00:00:01Z' }, { updated_at: '2026-10-23T00:00:01Z' })).toBe(false)
  })
})
