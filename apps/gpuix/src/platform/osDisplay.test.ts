import { expect, test } from 'bun:test'
import { parseGsettingsBool, parsePortalContrast } from './osDisplay.ts'

test('reads gsettings and portal replies', () => {
  expect(parseGsettingsBool('true\n')).toBe(true)
  expect(parseGsettingsBool('false')).toBe(false)
  expect(parseGsettingsBool('high-contrast: true')).toBe(true)
  expect(parseGsettingsBool('No such schema “org.gnome.desktop.a11y.interface”')).toBe(null)
  expect(parsePortalContrast('(<uint32 1>,)')).toBe(true)
  expect(parsePortalContrast('(<<uint32 0>>,)')).toBe(false)
  expect(parsePortalContrast('Error: GDBus.Error:org.freedesktop.portal.Error.NotFound')).toBe(null)
})

