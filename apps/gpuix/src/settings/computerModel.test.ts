import { expect, test } from 'bun:test'
import { activeDriver, noteKey, offeredDrivers } from './computerModel.ts'

test('older daemons without drivers fall back to the platform', () => {
  expect(offeredDrivers({}, 'macos')).toEqual(['cua_driver'])
  expect(offeredDrivers({}, 'windows')).toEqual(['agent_desktop'])
  expect(offeredDrivers({ drivers: ['cua_driver', 'agent_desktop'] }, 'macos')).toEqual(['cua_driver', 'agent_desktop'])
  expect(activeDriver({}, 'linux')).toBe('agent_desktop')
  expect(activeDriver({ driver: 'agent_desktop', drivers: ['cua_driver', 'agent_desktop'] }, 'macos')).toBe('agent_desktop')
  expect(activeDriver({ drivers: ['cua_driver', 'agent_desktop'] }, 'macos', 'agent_desktop')).toBe('agent_desktop')
  expect(activeDriver({}, 'macos', 'agent_desktop')).toBe('cua_driver')
})
test('notes key by app id', () => {
  expect(noteKey({ bundle_id: 'a', app_id: 'code.exe' })).toBe('code.exe')
  expect(noteKey({ bundle_id: 'a' })).toBe('a')
  // An older daemon's default app id is an empty string.
  expect(noteKey({ bundle_id: 'a', app_id: '' })).toBe('a')
})

