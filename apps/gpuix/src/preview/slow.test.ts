import { expect, test } from 'bun:test'
import type { PortLoad } from '../../../../packages/kybern-client/src/types.ts'
import { looksSlow, slowLoadText } from './slow.ts'

const load = (patch: Partial<PortLoad> = {}): PortLoad => ({ received_bytes: 4_200_000, bytes_per_second: 90_000, open_requests: 12, elapsed_ms: 4000, ...patch })

test('a fast, finished or stalled-before-any-bytes load shows nothing', () => {
  expect(slowLoadText(undefined)).toBeNull()
  expect(slowLoadText(load({ elapsed_ms: 2500 }))).toBeNull()
  expect(slowLoadText(load({ open_requests: 0 }))).toBeNull()
  expect(slowLoadText(load({ received_bytes: 0 }))).toBeNull()
})

test('a load on a fast link shows nothing, unless much is left or it runs long', () => {
  expect(slowLoadText(load({ bytes_per_second: 5_000_000, expected_bytes: 31_000_000 }))).toBeNull()
  expect(slowLoadText(load({ bytes_per_second: 2_000_000 }))).toBeNull()
  expect(looksSlow(load({ bytes_per_second: 1_000_000, expected_bytes: 31_000_000 }))).toBe(true)
  expect(looksSlow(load({ bytes_per_second: 2_000_000, elapsed_ms: 12_000 }))).toBe(true)
  expect(looksSlow(load({ bytes_per_second: 90_000 }))).toBe(true)
})

