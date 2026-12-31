// Screens that run somewhere else, as plain data: a sandbox's desktop and phones. Who has the mouse, how large the screen should
// be for the room it has, and which phone opens first. The views are `Desktop.tsx` and `Phone.tsx`.

export interface Size { width: number; height: number }
export interface Rect extends Size { x: number; y: number }

/** `live` is the only phase with a moving picture. `reconnecting` and `lost` keep the last one, dimmed. */
export type Phase = 'off' | 'starting' | 'connecting' | 'live' | 'reconnecting' | 'lost'

export interface RemoteScreen {
  phase: Phase
  /** The remote screen's own resolution. */
  size: Size
  /** The agent that uses the screen now, whichever of its threads that is. It waits while the person has control. */
  agent?: { provider: string; name: string }
  /** The person has the mouse and keyboard. */
  mine: boolean
  /** Where the remote pointer is, in the screen's own pixels. */
  pointer?: { x: number; y: number }
  /** Something plays there. Unset while it is silent. */
  sound?: 'on' | 'muted'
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
 *  screen keeps its size while one uses it, and takes the tab's afterwards. */
export function wantedSize(room: Size, screen: Pick<RemoteScreen, 'size' | 'agent' | 'mine'>): Size {
  if (screen.agent && !screen.mine) return screen.size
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
  place: { id: string; name: string; mac?: boolean; /** A sandbox has one phone, so it is listed by its own name. */ sandbox?: boolean; asleep?: boolean }
  on: boolean
  size: Size
}

export interface PhoneGroup { id: string; name: string; phones: (Phone & { detail?: string })[] }

/** Every phone by the machine it runs on, the thread's own first, then where one is on; those in sandboxes share the group
 *  "Android". In a group the ones that are on lead. */
export function phoneGroups(phones: readonly Phone[], here?: string): PhoneGroup[] {
  const groups = new Map<string, PhoneGroup & { rank: number }>()
  for (const phone of phones) {
    const { sandbox } = phone.place
    const id = sandbox ? 'sandboxes' : phone.place.id
    const group = groups.get(id) ?? { id, name: sandbox ? 'Android' : phone.place.name, phones: [], rank: 2 }
    if (phone.place.id === here) group.rank = 0
    const twin = phones.some((other) => other.id !== phone.id && other.place.id === id && other.name === phone.name)
    if (phone.on && group.rank) group.rank = 1
    group.phones.push({ ...phone, name: sandbox ? phone.place.name : twin ? `${phone.name}, ${phone.version}` : phone.name, ...(phone.on ? { detail: 'On' } : phone.place.asleep ? { detail: 'Asleep' } : {}) })
    groups.set(id, group)
  }
  return [...groups.values()].sort((a, b) => a.rank - b.rank).map(({ rank: _rank, ...group }) => ({ ...group, phones: group.phones.sort((a, b) => Number(b.on) - Number(a.on)) }))
}

/** The phone that opens without a choice: the one that is on where the thread runs, else on a Mac, else anywhere. One that is off
 *  opens with a Start button, never by itself. */
export function firstPhone(phones: readonly Phone[], here?: string): Phone | undefined {
  const on = phones.filter((phone) => phone.on)
  return on.find((phone) => phone.place.id === here) ?? on.find((phone) => phone.place.mac) ?? on[0] ?? phones.find((phone) => phone.place.id === here) ?? phones[0]
}
