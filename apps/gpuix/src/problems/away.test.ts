import { expect, test } from 'bun:test'
import { OfflineError } from '../../../../packages/kybern-client/src/machineClient.ts'
import { orToastWhenAway } from './away.ts'

test('an away machine is toasted and hands back null; anything else is untouched', () => {
  const shown: [unknown, { action: string }][] = []
  const show = ((error: unknown, context: { action: string }) => { shown.push([error, context]); return '' }) as Parameters<typeof orToastWhenAway>[2]
  const away = new OfflineError('sm', false, 'SatyaMas is offline. Try again when it reconnects.')
  expect(orToastWhenAway(() => { throw away }, 'continue on Work', show)).toBeNull()
  expect(shown).toEqual([[away, { action: 'continue on Work' }]])
  expect(orToastWhenAway(() => 42, 'x', show)).toBe(42)
  expect(() => orToastWhenAway(() => { throw new TypeError('boom') }, 'x', show)).toThrow(TypeError)
  expect(shown.length).toBe(1)
})
