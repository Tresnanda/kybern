// What a computer's row and its sheet say (Settings → Machines), from the machine set's row, the member card the network
// reported and the machine's own `machines.info`. Pure, so the words are tested without a window.
import { looksGeneratedName, shortMachineName } from '../../../../packages/kybern-client/src/forkMachine.ts'
import { harnessChips, machineSpecs, osKind, type HarnessChip, type MachineSpecs, type OsKind } from '../../../../packages/kybern-client/src/machineSpecs.ts'
import type { ConnectMachine, KeepReachableStatus, MachineCard, MachineInfo } from '../../../../packages/kybern-client/src/types.ts'
import { machineGlyph } from '../../../../packages/kybern-client/src/machineMerge.ts'
import type { MachineRow } from '../machines/index.ts'
import { daemonLinkDown, LINK_DOWN_TEXT, reachText, shownStatus, statusText, statusTone, type Tone } from '../machines/format.ts'
import type { NetworkStatus, RouteKind } from '../../../../packages/kybern-client/src/types.ts'

export interface MachineCardModel {
  machineId: string
  /** As people say it: no `.local` or tailnet suffix. */
  name: string
  row: MachineRow
  member: boolean
  tone: Tone
  /** What its row says: Online, when it was last seen, or what it waits for. */
  status: string
  /** How this app reaches it now, for its sheet; null while it doesn't, and for this computer. */
  way: string | null
  version: string | null
  os: OsKind | null
  /** "macOS", or the raw name of an OS we have no mark for. */
  osLabel: string | null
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
    const named = raw.isLocal && input.selfName ? { name: input.selfName, glyph: machineGlyph({ machineId: raw.machineId, name: input.selfName }) } : {}
    const row: MachineRow = { ...raw, ...named, status, offline: reaching ? false : raw.offline, ...(lastSeenAt !== undefined ? { lastSeenAt } : {}) }
    const version = card?.version ?? row.version
    const harnesses = card?.harnesses?.length ? card.harnesses : []
    const info = input.infos[row.machineId]
    const connect = connectText(row)
    const via = card?.relay_via ? names.get(card.relay_via) : row.relayVia ? names.get(row.relayVia) : undefined
    return {
      machineId: row.machineId,
      name: shortMachineName(row.name) || row.name,
      row,
      member: row.member,
      tone: connect || reaching || linkDown ? 'warn' : row.status === 'relaying' ? 'good' : statusTone(row.status),
      // That another computer passes it on is for its sheet: it is online all the same.
      status: connect ?? (reaching ? reachText(!!row.connecting) : linkDown ? LINK_DOWN_TEXT : statusText({ status: row.status === 'relaying' ? 'online' : row.status, ...(row.lastSeenAt !== undefined ? { lastSeenAt: row.lastSeenAt } : {}), ...(row.error ? { error: row.error } : {}) }, input.now).replace(' · last seen unknown', '')),
      way: row.isLocal || row.offline || reaching ? null : wayText(row.route, via),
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

const WAY: Partial<Record<RouteKind, string>> = { direct_tailnet: 'Tailscale', direct_advertised: 'Direct', ssh: 'SSH', connect: 'Internet' }
function wayText(route: RouteKind | undefined, via: string | undefined): string | null {
  if (route === 'relay') return via ? `Through ${shortMachineName(via) || via}` : 'Through another computer'
  return (route && WAY[route]) ?? null
}

/** This computer first, then by name: a row keeps its place when a computer goes away or comes back. */
export const inOrder = (cards: readonly MachineCardModel[]): MachineCardModel[] => [...cards].sort((a, b) => Number(b.row.isLocal) - Number(a.row.isLocal) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))

/** What it takes to get into a machine of the account, where its status doesn't say it. */
function connectText(row: MachineRow): string | null {
  if (!row.offline) return null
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

// ---- what needs the person ----

type Named = Pick<MachineCardModel, 'machineId' | 'name' | 'member' | 'canRename'> & { row: Pick<MachineRow, 'isLocal'> }
/** A name that doesn't tell a computer apart: two have the same, or its host made it up (`srv1544252`). Only one that can be renamed here. */
export function nameTrouble(cards: readonly Named[]): { kind: 'same' | 'made-up'; machineId: string; name: string } | null {
  const key = (card: Named) => card.name.trim().toLowerCase()
  const counts = new Map<string, number>()
  for (const card of cards) counts.set(key(card), (counts.get(key(card)) ?? 0) + 1)
  const same = cards.filter((card) => card.canRename && counts.get(key(card))! > 1)
  const card = same.find((item) => !item.row.isLocal) ?? same[0]
  if (card) return { kind: 'same', machineId: card.machineId, name: card.name }
  const made = cards.find((item) => item.member && item.canRename && looksGeneratedName(item.name))
  return made ? { kind: 'made-up', machineId: made.machineId, name: made.name } : null
}

/** Tailscale is off while a computer that is joined over it can't be reached: then it is what to fix. */
export function tailscaleTrouble(status: Pick<NetworkStatus, 'enabled' | 'tailscale'> | null, cards: readonly Pick<MachineCardModel, 'member' | 'row'>[]): 'missing' | 'stopped' | null {
  if (!status?.enabled || !status.tailscale || (status.tailscale.installed && status.tailscale.running)) return null
  if (!cards.some((card) => card.member && !card.row.isLocal && !card.row.paused && card.row.offline)) return null
  return status.tailscale.installed ? 'stopped' : 'missing'
}

/**
 * "Reachable when Kybern is closed": what its switch has to add, or null where this computer cannot register a login item
 * (an older daemon, an unsupported system).
 */
export function reachableRow(status: KeepReachableStatus | null | undefined): { description: string | null; problem: boolean; locked: boolean } | null {
  if (!status?.kind) return null
  if (status.external) return { description: 'Another service on this computer already starts Kybern when you sign in.', problem: false, locked: true }
  const problem = status.error ?? status.warnings?.[0] ?? null
  return { description: problem, problem: !!problem, locked: false }
}
