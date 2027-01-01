// Screens that run somewhere else, as plain data: a sandbox's desktop and phones. Who has the mouse, how large the screen should
// be for the room it has, and which phone opens first. The views are `Desktop.tsx` and `Phone.tsx`.
import type { PhoneNeed, ToolCall } from '../../../../packages/kybern-client/src/types.ts'

export interface Size { width: number; height: number }
export interface Rect extends Size { x: number; y: number }

/** `live` is the only phase with a moving picture. `reconnecting` and `lost` keep the last one, dimmed. `blank`: the phone is on and
 *  answers, but no picture has come. `failed`: the other side says there won't be one, and why. */
export type Phase = 'off' | 'starting' | 'connecting' | 'live' | 'reconnecting' | 'lost' | 'failed' | 'blank'

export interface RemoteScreen {
  phase: Phase
  /** The remote screen's own resolution. */
  size: Size
  /** The agent that uses the screen now, whichever of its threads that is. It waits while the person has control. */
  agent?: { provider: string; name: string; thread?: string; /** What it does now, for an agent of another thread. */ call?: ToolCall }
  /** The person has the mouse and keyboard. */
  mine: boolean
  /** Where the remote pointer is, in the screen's own pixels. */
  pointer?: { x: number; y: number }
  /** Something plays there. Unset while it is silent. */
  sound?: 'on' | 'muted'
  /** What it needs is put there first, once. */
  first?: boolean
  /** The size may change now. The other side says so too: it knows of an agent before a client does. */
  resizable?: boolean
  /** The last picture, for while there is none. */
  still?: string
  /** What `failed` or `lost` came of. */
  error?: unknown
  /** What it costs an hour while it is on. */
  price?: string
  /** The technical text of a lost connection. */
  detail?: string
}

/** What the one control button does. Without an agent there is nobody to take the screen from, so there is none. */
export function controlAction(screen: RemoteScreen): 'take' | 'hand-back' | null {
  if (screen.phase !== 'live' || !screen.agent) return null
  return screen.mine ? 'hand-back' : 'take'
}

/** Whether a click on the picture reaches the remote screen. The one that takes control doesn't: it was aimed at a picture. */
export const takesInput = (screen: RemoteScreen): boolean => screen.phase === 'live' && (screen.mine || !screen.agent)

/** Control goes back by itself after this long without input. */
export const IDLE_HAND_BACK_MS = 60_000

/** Desktop apps fall apart below this width, so a narrower tab shows a screen this wide, scaled down. */
export const LEAST_WIDTH = 800

/** The resolution a desktop should have for a tab of this size. An agent aims at coordinates of the last picture it saw, so the
 *  screen keeps its size while one uses it, also while the person has control in between, and takes the tab's afterwards. */
export function wantedSize(room: Size, screen: Pick<RemoteScreen, 'size' | 'agent' | 'resizable'>): Size {
  if (screen.agent || screen.resizable === false) return screen.size
  const scale = Math.max(1, LEAST_WIDTH / Math.max(1, room.width))
  const even = (value: number) => 2 * Math.round((value * scale) / 2)
  return { width: even(room.width), height: even(room.height) }
}

/** The picture in the middle of its room, as large as it fits. */
export function pictureRect(room: Size, size: Size): Rect {
  const scale = Math.min(room.width / size.width, room.height / size.height)
  // Less than two points short of an edge is rounding, and would show as a hairline.
  const fill = (length: number, whole: number) => (whole - length < 2 ? whole : Math.round(length))
  const width = fill(size.width * scale, room.width), height = fill(size.height * scale, room.height)
  return { x: Math.round((room.width - width) / 2), y: Math.round((room.height - height) / 2), width, height }
}

// ---- phones ----

export interface Phone {
  id: string
  name: string
  system: 'ios' | 'android'
  /** "iOS 27.1". */
  version: string
  /** The machine or sandbox it runs on. */
  place: { id: string; name: string; mac?: boolean; /** One with Android has one phone, so it is listed by its own name. An iPhone's is a Mac with several. */ sandbox?: boolean; asleep?: boolean; /** "$1.20 an hour": starting a phone there while it is off starts a Mac. */ price?: string }
  on: boolean
  /** Its machine says that it is on its way. */
  starts?: boolean
  /** Never started. Its first start takes longer. */
  fresh?: boolean
  /** A phone somebody holds, on a cable: it can't be turned off from here. */
  real?: boolean
  size: Size
  /** Why it can't be used, or why its last start failed. */
  problem?: unknown
}

/** What a machine lacks before it can run a phone. Each has one fix. */
export type Need = PhoneNeed
/** A machine that can have phones. Each answers for itself, so one that is slow or away never holds back the others' phones. */
export interface PhoneHost {
  id: string
  name: string
  mac?: boolean
  /** `installing`: Kybern's helper goes onto it, the first time only. `failed`: that didn't work. `old`: its Kybern knows no phones. */
  state: 'ready' | 'looking' | 'installing' | 'failed' | 'offline' | 'old'
  needs?: readonly Need[]
  /** How far a download is, "3.1 of 8.4 GB". */
  progress?: string
  /** Why `failed`, or why iOS wasn't installed. */
  problem?: unknown
}

/** More than one machine or sandbox: only then does a phone say where it runs. */
export const namesPlaces = (phones: readonly Phone[], hosts: readonly PhoneHost[]): boolean =>
  new Set([...hosts.map((host) => host.id), ...phones.map((phone) => phone.place.id)]).size > 1

export interface PhoneRow extends Phone { detail?: string }
/** Without a label its rows speak for themselves. */
export interface PhoneGroup { id: string; label?: string; phones: PhoneRow[] }

/** The phone that was picked. A new iPhone is picked by its sandbox, whose phones are only known once its Mac runs. */
export const pickedPhone = (phones: readonly Phone[], picked: string | undefined): Phone | undefined => {
  if (!picked) return undefined
  const own = phones.find((phone) => phone.id === picked)
  if (own) return own
  const there = phones.filter((phone) => phone.id.startsWith(`${picked}:`))
  return there.find((phone) => phone.on || phone.starts) ?? there[0]
}
const inAndroid = (phone: Phone) => !!phone.place.sandbox && phone.system === 'android'

/** The phones that are on, then the rest by machine: the thread's own first, the sandboxes last. Phones that were never
 *  started are listed too, after the ones in use. */
export function phoneGroups(phones: readonly Phone[], hosts: readonly PhoneHost[], here?: string): PhoneGroup[] {
  const names = namesPlaces(phones, hosts)
  const title = (phone: Phone) => {
    if (inAndroid(phone)) return phone.place.name
    const twin = phones.some((other) => other.id !== phone.id && other.place.id === phone.place.id && other.name === phone.name)
    return twin ? `${phone.name}, ${phone.version}` : phone.name
  }
  const on = phones.filter((phone) => phone.on)
  const groups = new Map<string, PhoneGroup & { rank: number }>()
  for (const phone of phones) {
    if (phone.on) continue
    const shared = inAndroid(phone), id = shared ? 'sandboxes' : phone.place.id
    const group = groups.get(id) ?? { id, ...(shared ? { label: 'Android sandboxes' } : names ? { label: phone.place.name } : {}), phones: [], rank: shared ? 3 : phone.place.sandbox ? 2 : phone.place.id === here ? 0 : 1 }
    group.phones.push({ ...phone, name: title(phone), ...(shared && phone.place.asleep ? { detail: 'Asleep' } : {}) })
    groups.set(id, group)
  }
  const rest = [...groups.values()].sort((a, b) => a.rank - b.rank)
    .map(({ rank: _rank, ...group }) => ({ ...group, phones: group.phones.sort((a, b) => Number(!!a.fresh) - Number(!!b.fresh)) }))
  const running = on.map((phone) => ({ ...phone, name: title(phone), ...(names ? { detail: inAndroid(phone) ? phone.version : phone.place.name } : {}) }))
  return [...(running.length ? [{ id: 'running', label: 'Running', phones: running }] : []), ...rest]
}

/** What to say while a phone starts. One on a cloud Mac waits for that first. */
export const startWords = (phone: Phone): { title: string; body?: string } => ({
  title: `Starting ${phone.name}`,
  ...(phone.place.asleep && phone.place.price ? { body: 'Its Mac takes a few minutes.' } : phone.fresh ? { body: 'The first start takes longer.' } : {}),
})

/** The machines that have no phones to show yet: they stand at the end of the list, so nothing above moves when one answers. */
export const waitingHosts = (hosts: readonly PhoneHost[]): readonly PhoneHost[] => hosts.filter((host) => host.state !== 'ready')

/** What can be added, by machine. */
export function phoneNeeds(hosts: readonly PhoneHost[]): { host: PhoneHost; need: Need }[] {
  return hosts.flatMap((host) => (host.state === 'ready' ? (host.needs ?? []).map((need) => ({ host, need })) : []))
}

/** The phone that opens without a choice: the one that is on where the thread runs, else on a Mac, else anywhere. One that is off
 *  opens with a Start button, never by itself. */
export function firstPhone(phones: readonly Phone[], here?: string): Phone | undefined {
  const on = phones.filter((phone) => phone.on)
  return on.find((phone) => phone.place.id === here) ?? on.find((phone) => phone.place.mac) ?? on[0] ?? phones.find((phone) => phone.place.id === here) ?? phones[0]
}

export type PhoneView =
  | { show: 'phone'; phone: Phone }
  /** Something is missing on a machine. */
  | { show: 'need'; host: PhoneHost; need: Need }
  | { show: 'installing' | 'failed' | 'offline'; host: PhoneHost }
  | { show: 'looking' | 'none' }

/** What the panel shows: what was picked, else a phone, else the nearest reason there is none. */
export function phoneView({ phones, hosts, picked, need, here }: { phones: readonly Phone[]; hosts: readonly PhoneHost[]; picked?: string; need?: { host: string; need: Need }; here?: string }): PhoneView {
  const asked = need && hosts.find((host) => host.id === need.host)
  if (asked && asked.needs?.includes(need.need)) return { show: 'need', host: asked, need: need.need }
  const own = pickedPhone(phones, picked)
  // The one that was picked is on a machine that hasn't answered yet: another would only take its place for a moment.
  if (picked && !own && hosts.some((host) => host.state === 'looking' && picked.startsWith(`${host.id}/`))) return { show: 'looking' }
  const phone = own ?? firstPhone(phones, here)
  if (phone) return { show: 'phone', phone }
  const near = [...hosts].sort((a, b) => Number(b.id === here) - Number(a.id === here))
  for (const state of ['installing', 'failed'] as const) { const host = near.find((one) => one.state === state); if (host) return { show: state, host } }
  if (near.some((host) => host.state === 'looking')) return { show: 'looking' }
  // A Mac is one step from an iPhone. Without one, an Android sandbox is the shortest way, and `none` offers it.
  const mac = phoneNeeds(near).find((one) => one.need !== 'android' && one.need !== 'emulator')
  if (mac) return { show: 'need', ...mac }
  const away = near.find((host) => host.mac && host.state === 'offline')
  return away ? { show: 'offline', host: away } : { show: 'none' }
}

// ---- the phone itself ----

export type PhoneButton = 'home' | 'back' | 'recents' | 'rotate' | 'notify'
export const TEXT_SIZES = ['Small', 'Default', 'Large', 'Extra large'] as const
export const PLACES = ['San Francisco', 'New York', 'London', 'Stockholm', 'Tokyo'] as const
export const PERMISSIONS = ['Camera', 'Microphone', 'Photos', 'Location', 'Contacts', 'Notifications'] as const
export interface PhoneSettings {
  dark?: boolean
  text?: (typeof TEXT_SIZES)[number]
  contrast?: boolean
  stillness?: boolean
  place?: (typeof PLACES)[number]
  /** The app in front, and what it may use. */
  app?: { id?: string; name: string; may: readonly (typeof PERMISSIONS)[number][] }
}

/** A floating phone keeps the phone's own shape. `height` is what the person dragged it to. */
export function floatSize(screen: Size, height: number, bounds?: Size): Size {
  const most = bounds ? Math.min(bounds.height * 0.6, (bounds.width * 0.5 * screen.height) / screen.width) : Infinity
  const tall = Math.round(Math.max(240, Math.min(height, most)))
  return { width: Math.round((tall * screen.width) / screen.height), height: tall }
}
