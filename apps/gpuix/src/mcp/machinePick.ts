// Which machine Settings → Tools manages, without the app's state so it can be tested: the picker's choices, the machine the page
// acts on, and whether that machine's daemon can be managed from here.
import type { MachineId } from '../../../../packages/kybern-client/src/types.ts'
import { MCP_GATEWAY_FEATURE } from './model.ts'

/** What the picker needs of a machine (`MachineRow`). */
export interface ToolsMachineRow { machineId: MachineId; name: string; isLocal: boolean; offline: boolean }

/** A choice in the picker, in the settings `Select`'s shape. */
export interface ToolsMachineOption { value: MachineId; label: string; disabled: boolean }

/** The picker's choices, this computer first, or null with one machine. An away machine is listed but can't be picked. */
export function toolsMachineOptions(rows: readonly ToolsMachineRow[]): ToolsMachineOption[] | null {
  if (rows.length < 2) return null
  const ordered = [...rows.filter((row) => row.isLocal), ...rows.filter((row) => !row.isLocal)]
  return ordered.map((row) => ({
    value: row.machineId,
    label: row.isLocal ? `${row.name} (this computer)` : row.offline ? `${row.name} is offline` : row.name,
    disabled: !row.isLocal && row.offline,
  }))
}

/** The machine the page acts on: the picked one while it is another listed machine, else this computer (`undefined`). */
export function toolsMachineOf(picked: MachineId | null, rows: readonly ToolsMachineRow[]): MachineId | undefined {
  if (!picked || rows.length < 2) return undefined
  const row = rows.find((item) => item.machineId === picked)
  return row && !row.isLocal ? row.machineId : undefined
}

/**
 * Whether another machine's daemon can be managed from here: `ready`, `update` (it answers but has no gateway), or `unknown`
 * (it hasn't said what it can do yet: away, or still connecting).
 */
export function toolsSupport(features: readonly string[] | null | undefined): 'ready' | 'update' | 'unknown' {
  if (!features) return 'unknown'
  return features.includes(MCP_GATEWAY_FEATURE) ? 'ready' : 'update'
}
