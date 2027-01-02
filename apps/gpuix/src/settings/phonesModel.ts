// Who can reach this computer, as Settings → Machines lists it: the phones of the account and the ones that paired with a code, each
// person's phone once, and apart from them the access other computers have. Pure, so the rules are tested without a window.
import { shortMachineName } from '../../../../packages/kybern-client/src/forkMachine.ts'
import type { ConnectDevice, ConnectKind, TokenInfo } from '../../../../packages/kybern-client/src/types.ts'
import { lastSeen } from '../machines/format.ts'
import { osName } from './machinesModel.ts'

export interface PhoneRow {
  /** The account's device id, or the id of the token it paired for. */
  id: string
  name: string
  tablet: boolean
  /** It was there in the last minutes. */
  active: boolean
  status: string
  system: string | null
  addedAt: string
  /** On the account, so it signed in with GitHub. */
  onAccount: boolean
  /** The pairings that are this phone's too: they go with it. */
  tokens: string[]
}
/** Access that is no phone's: the app of a computer that isn't in the list, or a pairing a phone left behind when it signed in. */
export interface OtherAccess { id: string; name: string; status: string }

const MOBILE_OS: Record<string, string> = { android: 'Android', ios: 'iOS' }
/** What the phone app calls itself when it pairs: no name of a phone. */
const NAMELESS = 'kybern mobile'
const ACTIVE_MS = 3 * 60_000
const at = (date: string | null | undefined) => Date.parse(date ?? '') || 0
const plain = (name: string) => (shortMachineName(name) || name).trim().toLowerCase()

/** "Pixel 9 (via Studio PC)" → "Pixel 9" and "Studio PC". */
function read(label: string): { name: string; via: string | null } {
  const found = /^(.*?) \(via (.*?)\)/.exec(label.trim())
  return found ? { name: found[1]!.trim(), via: found[2]! } : { name: label.trim(), via: null }
}
const sentence = (text: string) => `${text[0]!.toUpperCase()}${text.slice(1)}`
/** "paired device" reads as a name; "iPad" is one already. */
const titled = (name: string) => (/[A-Z]/.test(name) ? name : sentence(name))
function seen(time: number, now: number): { active: boolean; status: string } {
  const active = time > 0 && now - time < ACTIVE_MS
  return { active, status: active ? 'Active now' : time ? sentence(lastSeen(time, now)) : 'Not used yet' }
}

export function accessOf({ devices, waiting = [], tokens, computers, computerIds = [], now = Date.now() }: {
  devices: readonly ConnectDevice[]
  /** Ids that wait for approval: their card asks about them. */
  waiting?: readonly string[]
  tokens: readonly TokenInfo[]
  /** The names of this person's computers. */
  computers: readonly string[]
  /** The ids of those the page lists. */
  computerIds?: readonly string[]
  now?: number
}): { phones: PhoneRow[]; others: OtherAccess[] } {
  const machines = new Set(computers.map(plain))
  const isComputer = (name: string) => name.toLowerCase() === 'bootstrap' || /^kybern desktop\b/i.test(name) || machines.has(plain(name))
  const live = tokens.filter((token) => !token.revoked && token.label !== 'bootstrap').map((token) => ({ token, ...read(token.label) }))
  const entryOf = (item: (typeof live)[number], kind: ConnectKind) => (item.token.connect?.kind === kind ? item.token.connect.id : null)
  const phoneOf = (item: (typeof live)[number]) => entryOf(item, 'device')
  const computerOf = (item: (typeof live)[number]) => entryOf(item, 'machine')
  const own = live.filter((item) => computerOf(item) || (!phoneOf(item) && isComputer(item.name)))
  const paired = live.filter((item) => !own.includes(item))
  const account = devices.filter((device) => !waiting.includes(device.id))

  // The daemon says which phone of the account a pairing was made for. For the others, from before it signed in or from an older
  // daemon, a pairing with its name is the same phone.
  const mine = new Map(account.map((device) => [device.id, paired.filter((item) => (phoneOf(item) ?? device.id) === device.id && (phoneOf(item) || plain(item.name) === plain(device.name)))]))
  const claimed = new Set([...mine.values()].flat())
  let rest = paired.filter((item) => !claimed.has(item))
  // The phone app pairs without a name. What nobody used since a phone signed in is what that phone left behind.
  const nameless = (item: (typeof live)[number]) => item.name.toLowerCase() === NAMELESS
  const guessed = (item: (typeof live)[number]) => nameless(item) && !phoneOf(item)
  const firstSignIn = account.length ? Math.min(...account.map((device) => at(device.added_at))) : 0
  const old = rest.filter((item) => guessed(item) && Math.max(at(item.token.last_used_at), at(item.token.created_at)) < firstSignIn)
  rest = rest.filter((item) => !old.includes(item))
  // And one that is in use while exactly one phone of the account never connected under its name is that phone.
  const unnamed = rest.filter(guessed), silent = account.filter((device) => !mine.get(device.id)!.length)
  if (unnamed.length === 1 && silent.length === 1) { mine.set(silent[0]!.id, unnamed); rest = rest.filter((item) => item !== unnamed[0]) }

  const phones: PhoneRow[] = account.map((device) => {
    const pairings = mine.get(device.id)!
    return {
      id: device.id, name: device.name, tablet: isTablet(device.name), system: MOBILE_OS[device.os.toLowerCase()] ?? osName(device.os), addedAt: device.added_at, onAccount: true,
      tokens: pairings.map((item) => item.token.id), ...seen(Math.max(at(device.last_active_at), ...pairings.map((item) => at(item.token.last_used_at))), now),
    }
  })
  // Pairings with one name are one phone: it paired again, or got in through another computer as well. Without a name each stands alone.
  const groups = new Map<string, typeof rest>()
  for (const item of rest) {
    const key = nameless(item) || /^paired device$/i.test(item.name) ? item.token.id : plain(item.name)
    groups.set(key, [...(groups.get(key) ?? []), item])
  }
  for (const items of groups.values()) {
    const first = items[0]!, name = nameless(first) ? 'Phone' : titled(first.name || 'Phone')
    phones.push({
      id: first.token.id, name, tablet: isTablet(name), system: null, addedAt: first.token.created_at, onAccount: false,
      tokens: items.map((item) => item.token.id), ...seen(Math.max(...items.map((item) => at(item.token.last_used_at))), now),
    })
  }
  phones.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) || a.addedAt.localeCompare(b.addedAt))
  const other = (item: (typeof live)[number], name: string): OtherAccess => ({ id: item.token.id, name, status: seen(at(item.token.last_used_at), now).status })
  return {
    phones,
    others: [
      ...own.filter((item) => {
        const id = computerOf(item)
        return id ? !computerIds.includes(id) : !machines.has(plain(item.name)) && !(item.via && machines.has(plain(item.via)))
      }).map((item) => other(item, item.via ?? (computerOf(item) ? item.name : 'Another computer'))),
      ...old.map((item) => other(item, 'An earlier phone')),
    ],
  }
}
const isTablet = (name: string) => /\b(ipad|tablet|tab)\b/i.test(name)
