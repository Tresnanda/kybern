// What a machine card says (Settings → Machines, design §5.2), from the machine set's row, the member card the network
// reported and the machine's own `machines.info`. Pure, so the words are tested without a window.
import { looksGeneratedName, shortMachineName } from '../../../../packages/kybern-client/src/forkMachine.ts'
import { harnessChips, machineSpecs, osKind, type HarnessChip, type MachineSpecs, type OsKind } from '../../../../packages/kybern-client/src/machineSpecs.ts'
import type { ConnectMachine, KeepReachableStatus, MachineCard, MachineInfo } from '../../../../packages/kybern-client/src/types.ts'
import { machineGlyph } from '../../../../packages/kybern-client/src/machineMerge.ts'
import type { MachineRow } from '../machines/index.ts'
import { daemonLinkDown, LINK_DOWN_TEXT, reachText, shownStatus, statusText, statusTone, type Tone } from '../machines/format.ts'

export interface MachineCardModel {
  machineId: string
  /** As people say it: no `.local` or tailnet suffix. */
  name: string
  row: MachineRow
  member: boolean
  tone: Tone
  status: string
  /** The machine's version, shown beside its status. */
  version: string | null
  os: OsKind | null
  /** "macOS", or the raw name of an OS we have no mark for. */
  osLabel: string | null
  /** The Tailscale name: a tooltip on the machine's name. */
  tsName: string | null
  /** CPU, memory and GPUs once the machine answered `machines.info`; empty while unknown. */
  specs: MachineSpecs
  /** Only the harnesses the machine has. */
  harnesses: HarnessChip[]
  /** The machine (or its network card) said which harnesses it has; false for one that never answered. */
  harnessesKnown: boolean
  /** The daemon the user is at reports it online, and this app is still connecting to it. */
  reaching: boolean
  /** This app reaches it, and the daemon of this computer has no session to it: what goes through the daemon fails. */
  linkDown: boolean
  /** The machine runs an older version than the newest one it would take. */
  behind: boolean
  canPause: boolean
  canRename: boolean
}

const OS_NAME: Record<string, string> = { macos: 'macOS', darwin: 'macOS', windows: 'Windows', linux: 'Linux' }
export const osName = (os: string | undefined | null) => (os ? OS_NAME[os.toLowerCase()] ?? os : null)

export function buildCards(input: {
  rows: readonly MachineRow[]
  members: readonly MachineCard[]
  infos: Record<string, MachineInfo | false>
  /** The machines that run an older version than they would take (`updateAll/plan.ts`). */
  behind?: ReadonlySet<string>
  /** The machines of the Kybern Connect account. */
  account?: readonly ConnectMachine[]
  /** This computer's name; its row may only be called "This computer", which the card says beside the name. */
  selfName?: string
  now?: number
}): MachineCardModel[] {
  const cards = new Map(input.members.map((card) => [card.machine_id, card]))
  const names = new Map(input.rows.map((row) => [row.machineId, row.name]))
  const account = new Map((input.account ?? []).map((machine) => [machine.id, machine]))
  return [...input.rows, ...accountRows(input.rows, input.account ?? [])].map((raw) => {
    const card = cards.get(raw.machineId)
    // The status the picker shows: online when the daemon the user is at says so, even while this app's own connection
    // is down, with a note that this computer is still reaching it (ADE-124).
    const status = shownStatus(raw.status, card?.status)
    const reaching = status !== raw.status
    const linkDown = daemonLinkDown(raw.status, card?.status, raw.isLocal)
    // When it was last seen: whichever saw it last, this app or the daemon.
    const daemonSeen = card?.last_seen_at ? Date.parse(card.last_seen_at) : NaN
    const active = Date.parse(account.get(raw.machineId)?.last_active_at ?? '')
    const seen = [daemonSeen, active, raw.lastSeenAt ?? NaN].filter(Number.isFinite)
    const lastSeenAt = seen.length ? Math.max(...seen) : undefined
    const named = raw.isLocal && !raw.member && input.selfName ? { name: input.selfName, glyph: machineGlyph({ machineId: raw.machineId, name: input.selfName }) } : {}
    const row: MachineRow = { ...raw, ...named, status, offline: reaching ? false : raw.offline, ...(lastSeenAt !== undefined ? { lastSeenAt } : {}) }
    const version = card?.version ?? row.version
    const harnesses = card?.harnesses?.length ? card.harnesses : []
    const info = input.infos[row.machineId]
    const via = card?.relay_via ? names.get(card.relay_via) : row.relayVia ? names.get(row.relayVia) : undefined
    return {
      machineId: row.machineId,
      name: shortMachineName(row.name) || row.name,
      row,
      member: row.member,
      tone: connectText(row) ? 'warn' : reaching || linkDown ? 'warn' : statusTone(row.status),
      status: connectText(row) ?? (reaching ? reachText(!!row.connecting) : linkDown ? LINK_DOWN_TEXT : statusText({ status: row.status, ...(row.lastSeenAt !== undefined ? { lastSeenAt: row.lastSeenAt } : {}), ...(via ? { via } : {}), ...(row.overConnect ? { connect: true } : {}), ...(row.error ? { error: row.error } : {}) }, input.now)),
      reaching,
      linkDown,
      version: version || null,
      os: osKind(card?.os ?? row.os),
      osLabel: osName(card?.os ?? row.os ?? account.get(row.machineId)?.os),
      tsName: card?.ts_name || null,
      specs: machineSpecs(info),
      harnesses: harnessChips(info && info.harnesses?.length ? info.harnesses : harnesses),
      harnessesKnown: !!(info && info.harnesses) || !!card?.harnesses,
      behind: !row.isLocal && !!input.behind?.has(row.machineId),
      canPause: row.member && !row.isLocal,
      canRename: row.member,
    }
  })
}

/** What a machine on the account says beyond its status: that the way is the long one, or what it takes to get in there. */
function connectText(row: MachineRow): string | null {
  if (!row.offline && row.overConnect) return null
  switch (row.connect ? row.errorCode : undefined) {
    case 'waiting_for_approval': return row.approvalCode ? `Waiting to be allowed there · code ${row.approvalCode}` : 'Waiting to be allowed there'
    case 'approval_refused': return 'Didn’t allow this computer'
    case 'key_changed': return 'Has another key than before'
    default: return null
  }
}

/** Machines of the account that this app has no way to (it is at another computer's daemon): the account says what there is to say. */
export function accountRows(rows: readonly Pick<MachineRow, 'machineId'>[], account: readonly ConnectMachine[]): MachineRow[] {
  const shown = new Set(rows.map((row) => row.machineId))
  return account.filter((machine) => !machine.this_machine && !shown.has(machine.id)).map((machine) => ({
    machineId: machine.id, name: machine.name, status: machine.online ? 'online' : 'offline', offline: !machine.online, isLocal: false,
    glyph: machineGlyph({ machineId: machine.id, name: machine.name }), showGlyph: true, member: machine.member, paused: false, connect: true, os: machine.os,
  }))
}

export { doctorRows, doctorSummary, outboxRows, updateResultRows, updateSummary } from '../../../../packages/kybern-client/src/networkSettings.ts'
export type { DoctorRow, OutboxRowModel, UpdateResultRow } from '../../../../packages/kybern-client/src/networkSettings.ts'

// ---- "Name your machines" ----

/** Members whose name looks made up by a host or an installer (`srv1544252`, `VM-3-60-ubuntu`): the ones worth renaming. */
export function unnamedMachines(cards: readonly Pick<MachineCardModel, 'name' | 'member' | 'canRename'>[]): typeof cards {
  return cards.filter((card) => card.member && card.canRename && looksGeneratedName(card.name))
}

/**
 * "Keep this machine reachable when Kybern is closed": what the switch's row says, or null where this machine cannot
 * register a login item (an older daemon, an unsupported system). A problem replaces the explanation.
 */
export function reachableRow(status: KeepReachableStatus | null | undefined): { description: string; problem: boolean; locked: boolean } | null {
  if (!status?.kind) return null
  if (status.external) return { description: 'Another service on this computer already starts Kybern when you sign in.', problem: false, locked: true }
  const problem = status.error ?? status.warnings?.[0]
  if (problem) return { description: problem, problem: true, locked: false }
  if (!status.enabled) return { description: 'Your other machines reach this one only while Kybern is open.', problem: false, locked: false }
  return { description: 'Kybern starts in the background when you sign in, so your other machines reach this one with the app closed.', problem: false, locked: false }
}
