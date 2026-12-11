// Settings → Tools' machine chip: hidden with one machine, this computer first, an away machine listed but not pickable, and the
// page falling back to this computer when the picked machine leaves the set.
import { expect, test } from 'bun:test'
import { MCP_GATEWAY_FEATURE } from './model.ts'
import { toolsMachineOf, toolsMachineOptions, toolsSupport } from './machinePick.ts'

const mac = { machineId: 'm-mac', name: 'Mac', isLocal: true, offline: false }
const fedora = { machineId: 'm-fedora', name: 'fedora', isLocal: false, offline: false }
const vps = { machineId: 'm-vps', name: 'vps', isLocal: false, offline: true }

test('one machine: no chip, and the page is this computer’s', () => {
  expect(toolsMachineOptions([mac])).toBeNull()
  expect(toolsMachineOf('m-mac', [mac])).toBeUndefined()
})

test('several machines: this computer first, an away one disabled and named as offline', () => {
  expect(toolsMachineOptions([fedora, vps, mac])).toEqual([
    { value: 'm-mac', label: 'Mac (this computer)', disabled: false },
    { value: 'm-fedora', label: 'fedora', disabled: false },
    { value: 'm-vps', label: 'vps is offline', disabled: true },
  ])
})

test('the page acts on the picked machine while it is listed, else on this computer', () => {
  expect(toolsMachineOf(null, [mac, fedora])).toBeUndefined()
  expect(toolsMachineOf('m-mac', [mac, fedora])).toBeUndefined()
  expect(toolsMachineOf('m-fedora', [mac, fedora])).toBe('m-fedora')
  expect(toolsMachineOf('m-fedora', [mac])).toBeUndefined()
  expect(toolsMachineOf('m-gone', [mac, fedora])).toBeUndefined()
})

test('a machine without the gateway needs an update; one that hasn’t answered is not judged', () => {
  expect(toolsSupport([MCP_GATEWAY_FEATURE])).toBe('ready')
  expect(toolsSupport(['accounts.shared.v1'])).toBe('update')
  expect(toolsSupport(null)).toBe('unknown')
})
