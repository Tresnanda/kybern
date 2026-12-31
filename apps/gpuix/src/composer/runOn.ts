// What the Run on picker offers, as plain data (the view is `RunOnPicker.tsx`): places in the rail, each with its rows, which row
// is the current choice, what picking one does, and what the chip says. A place is the person's machines together (or the one
// computer there is), or a connected sandbox service.
import type { MachineChoice } from '../../../../packages/kybern-client/src/machineTarget.ts'
import { sandboxCpus, sandboxPrice, sandboxSpecs } from '../../../../packages/kybern-client/src/sandboxes.ts'
import { unusualSystem } from '../../../../packages/kybern-client/src/sandboxSystems.ts'
import type { MachineId, Project, SandboxSizeInfo, SandboxSystem } from '../../../../packages/kybern-client/src/types.ts'
import { chatSystems, preferredSize, type ExistingSandbox, type LastSandbox, type SandboxOffer, type SandboxTarget } from '../sandboxes/model.ts'
import { DESCRIBED_ROW_HEIGHT, HEADER_HEIGHT, LIST_PAD, PANEL_HEIGHT, RAIL_GAP, RAIL_PAD, RAIL_ROW_HEIGHT, ROW_HEIGHT } from './pickerSizes.ts'

export type RunOnAction =
  /** Unset: the only computer there is, which no pick has to name. */
  | { do: 'machine'; machineId?: MachineId }
  /** The machine has to get the project first. */
  | { do: 'add'; machineId: MachineId }
  | { do: 'new'; service: string; size?: string; system?: SandboxSystem }
  | { do: 'join'; service: string; boxId: string }
  | { do: 'setup' }

export type PlaceGlyph = { kind: 'this-computer' | 'sandboxes' } | { kind: 'machine'; machineId: MachineId } | { kind: 'service'; service: string }

/** A size in columns, so the numbers of a list line up. */
export interface SizeCells { cpus: number; memoryGb: number; price: string | null }

export interface RunOnRow {
  id: string
  title: string
  /** Under the title. */
  detail?: string
  /** At the row's end: the size of a sandbox. */
  hint?: string
  size?: SizeCells
  glyph?: PlaceGlyph
  checked: boolean
  action: RunOnAction
}

/** Without a label, a line sets it apart from the section over it. */
export interface RunOnSection { id: string; label: string | null; rows: RunOnRow[] }

export interface RunOnPlace {
  id: string
  group: 'computers' | 'sandboxes'
  label: string
  glyph: PlaceGlyph
  sections: RunOnSection[]
  /** What a new sandbox here can start with, and which one is chosen; unset where there is only one. */
  systems?: { options: readonly SandboxSystem[]; value: SandboxSystem }
  /** The row that is highlighted when the place is shown. */
  preferred: string
}

export interface RunOnInput {
  /** The computers, when there are several. */
  choices: readonly MachineChoice[]
  chosen?: MachineChoice | undefined
  /** The project as the computer the person is at has it; unset for a free chat. */
  project?: Pick<Project, 'name'> | undefined
  sandbox: { offered: boolean; offers: readonly SandboxOffer[]; existing: readonly ExistingSandbox[]; last: LastSandbox; wanted: boolean; target: SandboxTarget | null }
}

const nameOf = (choice: MachineChoice | undefined) => (!choice || choice.isLocal ? 'This computer' : choice.name)
const machineGlyph = (choice: MachineChoice | undefined): PlaceGlyph => (!choice || choice.isLocal ? { kind: 'this-computer' } : { kind: 'machine', machineId: choice.machineId })

export function runOnPlaces(input: RunOnInput): RunOnPlace[] {
  const { choices, sandbox } = input
  const computers = computersPlace(input)
  if (!sandbox.offered) return choices.length ? [computers] : []
  // No service is connected yet: one more row under the computers leads there.
  if (!sandbox.offers.length) return [{ ...computers, sections: [...computers.sections, SETUP] }]
  return [computers, ...sandbox.offers.map((offer) => servicePlace(offer, input))]
}

const SETUP: RunOnSection = { id: 'setup', label: null, rows: [{ id: 'sandbox-setup', title: 'Set up sandboxes…', glyph: { kind: 'sandboxes' }, checked: false, action: { do: 'setup' } }] }

/** The computers in one list. A click on one runs the chat there; how it runs, in its checkout or a worktree, is the tray's. */
function computersPlace({ choices, chosen, sandbox }: RunOnInput): RunOnPlace {
  const rows = choices.length > 1
    ? choices.map((choice): RunOnRow => ({
        id: `machine-${choice.machineId}`, title: nameOf(choice), glyph: machineGlyph(choice), checked: !sandbox.wanted && choice.machineId === chosen?.machineId,
        ...(choice.detail === 'Online' ? {} : { detail: choice.detail }), action: { do: choice.selectable ? 'machine' : 'add', machineId: choice.machineId },
      }))
    : [{ id: 'machine-only', title: 'This computer', glyph: { kind: 'this-computer' as const }, checked: !sandbox.wanted, action: { do: 'machine' as const } }]
  return {
    id: 'place-machines', group: 'computers', label: choices.length > 1 ? 'Your machines' : 'This computer', glyph: { kind: 'this-computer' },
    sections: [{ id: 'machines', label: null, rows }], preferred: rows.find((row) => row.checked)?.id ?? rows[0]!.id,
  }
}

export const sizeCells = (size: SandboxSizeInfo, among: readonly SandboxSizeInfo[]): SizeCells => ({ cpus: size.cpus, memoryGb: size.memory_mb / 1024, price: sandboxPrice(size, among) })

function servicePlace(offer: SandboxOffer, { project, sandbox }: RunOnInput): RunOnPlace {
  const { service, sizes } = offer
  const target = sandbox.wanted && sandbox.target?.service === service ? sandbox.target : null
  const newId = (size?: string) => `sandbox-new-${service}${size ? `-${size}` : ''}`
  const rows: RunOnRow[] = sizes.length
    ? sizes.map((size) => ({
        id: newId(size.id), title: sandboxSpecs(size), size: sizeCells(size, sizes),
        checked: !!target && !target.boxId && target.size === size.id, action: { do: 'new', service, size: size.id },
      }))
    : [{ id: newId(), title: 'Usual size', checked: !!target && !target.boxId, action: { do: 'new', service } }]
  const boxes = sandbox.existing.filter((box) => box.service === service).map((box): RunOnRow => {
    const size = sizes.find((item) => item.id === box.size)
    return {
      id: `sandbox-join-${box.boxId}`, title: box.name, detail: [unusualSystem(box.system), box.state, box.title].filter(Boolean).join(' · '),
      ...(size ? { hint: sandboxSpecs(size) } : {}), checked: target?.boxId === box.boxId, action: { do: 'join', service, boxId: box.boxId },
    }
  })
  const systems = chatSystems(offer), system = sandbox.last.system
  return {
    id: `place-${service}`, group: 'sandboxes', label: offer.name, glyph: { kind: 'service', service },
    ...(systems.length ? { systems: { options: systems, value: system && systems.includes(system) ? system : 'standard' as const } } : {}),
    sections: [{ id: 'new', label: 'New sandbox', rows }, ...(boxes.length ? [{ id: 'join', label: `Already in ${project!.name}`, rows: boxes }] : [])],
    preferred: [...rows, ...boxes].find((row) => row.checked)?.id ?? newId(sizes.length ? preferredSize(offer, sandbox.last.sizes[service]) : undefined),
  }
}

/** The place the current choice is in, else the first. */
export const chosenPlace = (places: readonly RunOnPlace[]): RunOnPlace | undefined => places.find((place) => rowsOf(place).some((row) => row.checked)) ?? places[0]

export const rowsOf = (place: RunOnPlace): RunOnRow[] => place.sections.flatMap((section) => section.rows)

/** The one thing a place offers: a click on the place does it, instead of asking for a second click. */
export function onlyRow(place: RunOnPlace): RunOnRow | undefined {
  const rows = rowsOf(place)
  return rows.length === 1 ? rows[0] : undefined
}

/** The system `by` steps from `from`, or undefined past an end. */
export const stepSystem = (systems: readonly SandboxSystem[], from: SandboxSystem, by: 1 | -1): SandboxSystem | undefined => systems[systems.indexOf(from) + by]

/** The row `by` steps from `from`, around the ends. */
export function stepRow(rows: readonly Pick<RunOnRow, 'id'>[], from: string, by: 1 | -1): string {
  const at = rows.findIndex((row) => row.id === from)
  return rows[at < 0 ? 0 : (at + by + rows.length) % rows.length]?.id ?? from
}

// ---- sizes ----

/** What scrolls in the pane, as list items; item 0 is the top padding. */
export type PaneItem = { kind: 'header'; id: string; label: string } | { kind: 'line'; id: string } | { kind: 'row'; id: string; row: RunOnRow }

export const paneItems = (place: RunOnPlace): PaneItem[] => place.sections.flatMap((section, i): PaneItem[] => [
  ...(section.label ? [{ kind: 'header' as const, id: `header-${section.id}`, label: section.label }] : i ? [{ kind: 'line' as const, id: `line-${section.id}` }] : []),
  ...section.rows.map((row) => ({ kind: 'row' as const, id: row.id, row })),
])

/** The line between two sections with its margins (`PickerSeparator`). */
const LINE_HEIGHT = 9
export const itemHeight = (item: PaneItem): number => (item.kind === 'header' ? HEADER_HEIGHT : item.kind === 'line' ? LINE_HEIGHT : item.row.detail ? DESCRIBED_ROW_HEIGHT : ROW_HEIGHT)
/** Over the list: a pane that starts with a row has it on the line of the rail's first one. */
export const paneTop = (place: RunOnPlace, railed: boolean): number => (railed && !place.sections[0]!.label ? RAIL_PAD + RAIL_INSET + (RAIL_ROW_HEIGHT - ROW_HEIGHT) / 2 : LIST_PAD)

/** The rail starts on the line of the pane's first label, whose list is padded less. */
export const RAIL_INSET = 3

export interface RailGroup { id: RunOnPlace['group']; places: RunOnPlace[] }
/** The rail's groups, with a line between them. */
export function railGroups(places: readonly RunOnPlace[]): RailGroup[] {
  return (['computers', 'sandboxes'] as const)
    .map((id): RailGroup => ({ id, places: places.filter((place) => place.group === id) }))
    .filter((group) => group.places.length)
}

function railHeight(places: readonly RunOnPlace[]): number {
  const lines = railGroups(places).length - 1
  return 2 * RAIL_PAD + RAIL_INSET + places.length * RAIL_ROW_HEIGHT + lines * LINE_HEIGHT + (places.length + lines - 1) * RAIL_GAP
}

/** As tall as what is in `place` (or the rail), up to the model picker's height; there, a little less, so that the edge cuts
 *  through a row and shows that more follows. */
export function panelHeight(place: RunOnPlace, places: readonly RunOnPlace[]): number {
  const railed = places.length > 1
  const items = paneItems(place)
  const least = railed ? railHeight(places) : 0
  const all = items.reduce((sum, item) => sum + itemHeight(item), paneTop(place, railed) + LIST_PAD)
  if (all <= PANEL_HEIGHT) return Math.max(least, all)
  let top = paneTop(place, railed), cut = PANEL_HEIGHT
  for (const item of items) {
    const middle = top + Math.round(itemHeight(item) * 0.6)
    if (middle > PANEL_HEIGHT) break
    if (item.kind === 'row') cut = middle
    top += itemHeight(item)
  }
  return Math.max(least, cut)
}

/** How many digits the widest number has, for a column of its own. */
export const digits = (values: readonly number[]): number => Math.max(1, ...values.map((value) => String(value).length))

// ---- the chip ----

export interface RunOnLabel { glyph: PlaceGlyph; name: string; detail?: string }

export function runOnLabel({ chosen, sandbox }: RunOnInput): RunOnLabel {
  if (sandbox.offered && sandbox.wanted) {
    const target = sandbox.target
    if (!target) return { glyph: { kind: 'sandboxes' }, name: 'New sandbox' }
    const offer = sandbox.offers.find((item) => item.service === target.service)
    const joined = target.boxId ? sandbox.existing.find((box) => box.boxId === target.boxId) : undefined
    if (joined) return { glyph: { kind: 'service', service: target.service }, name: joined.name }
    return { glyph: { kind: 'service', service: target.service }, name: offer?.name ?? target.service, detail: [unusualSystem(target.system), sizeLabel(offer?.sizes ?? [], target.size)].filter(Boolean).join(' · ') || undefined }
  }
  return { glyph: machineGlyph(chosen), name: nameOf(chosen) }
}

/** "4 CPUs", with the memory where that alone fits several sizes. */
function sizeLabel(sizes: readonly SandboxSizeInfo[], id: string | undefined): string {
  const size = sizes.find((item) => item.id === id)
  if (!size) return 'New sandbox'
  return sizes.filter((item) => item.cpus === size.cpus).length > 1 ? sandboxSpecs(size) : sandboxCpus(size)
}
