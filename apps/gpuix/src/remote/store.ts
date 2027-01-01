// The screens the app shows and what a person does with them. What fills it is a `RemoteSource`: `desktops.ts` for the desktops of
// sandboxes, `phones.ts` for phones, and made-up data of a fixture in place of both. Threads that share a sandbox share one screen, so a desktop is kept
// by its box, and by its thread where each agent has a screen of its own.
import { useSyncExternalStore, type ComponentType } from 'react'
import type { Thread } from '../../../../packages/kybern-client/src/types.ts'
import { REMOTE_SCREENS } from './flag.ts'
import { pickedPhone, type Need, type Phone, type PhoneButton, type PhoneHost, type PhoneSettings, type Rect, type RemoteScreen, type Size } from './model.ts'

/** Draws the newest frame of a screen in a box of this size: a stream's web view, or a still picture of a fixture. */
export type Picture = ComponentType<{ width: number; height: number; screen: Size }> & { /** It takes clicks and keys itself, and draws the pointers. */ stream?: { focus(): void; /** Something of the app lies on the picture: the page draws the shadow around it. */ shade(box: Rect & { radius: number } | null): void } }

export interface RemoteState {
  desktops: Readonly<Record<string, RemoteScreen>>
  phones: readonly Phone[]
  hosts: readonly PhoneHost[]
  /** The screens of the phones that are on. */
  phoneScreens: Readonly<Record<string, RemoteScreen>>
  phoneSettings: Readonly<Record<string, PhoneSettings>>
  /** The phone in a thread's panel, once the person picked one, or the setup they asked for instead. */
  picked: Readonly<Record<string, string>>
  asked: Readonly<Record<string, { host: string; need: Need } | undefined>>
  /** The phone that floats over the chat, and the thread it goes back to. */
  floating: { threadId: string; phoneId: string } | null
  pictures: Readonly<Record<string, Picture>>
}

/** What the person asks of the machine behind a screen. */
export interface RemoteSource {
  wake(id: string): void
  start(phoneId: string): void
  stop(phoneId: string): void
  press(phoneId: string, button: PhoneButton): void
  set(phoneId: string, settings: PhoneSettings): void
  /** Somebody opens the menu with its settings. */
  look?(phoneId: string): void
  /** Into the message that is written in the thread. */
  shoot?(phoneId: string, threadId: string): void
  /** The one fix for what a machine lacks, or another try at its helper. */
  fix(hostId: string, need?: Need): void
  reconnect(id: string): void
  /** Give a desktop another resolution. */
  resize(id: string, size: Size): void
  take?(id: string): void
  give?(id: string): void
  mute?(id: string, on: boolean): void
}

let state: RemoteState = { desktops: {}, phones: [], hosts: [], phoneScreens: {}, phoneSettings: {}, picked: {}, asked: {}, floating: null, pictures: {} }
let fixture: RemoteSource | null = null, desktops: RemoteSource | null = null, phones: RemoteSource | null = null
/** Whoever keeps this screen. A fixture keeps them all. */
const keeper = (id: string) => fixture ?? (state.desktops[id] ? desktops : phones)
const phoneKeeper = () => fixture ?? phones
export const setDesktops = (keeps: RemoteSource) => { desktops = keeps }
export const setPhones = (keeps: RemoteSource) => { phones = keeps }
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

/** Phones that were just added, and the panel each was added in. */
const added = new Map<string, string>()
/** The panel shows `phoneId` as soon as its machine lists it. */
export function showAdded(key: string, phoneId: string) { added.set(phoneId, key); setRemote({}) }

export function setRemote(patch: Partial<RemoteState>, from?: RemoteSource) {
  state = { ...state, ...patch }
  for (const [id, key] of added) if (pickedPhone(state.phones, id)) { added.delete(id); state = { ...state, picked: { ...state.picked, [key]: id }, asked: { ...state.asked, [key]: undefined } } }
  if (from) fixture = from
  for (const listener of listeners) listener()
}
export const getRemote = () => state
export const useRemote = () => useSyncExternalStore(subscribe, getRemote)

const boxOf = (thread: Pick<Thread, 'sandbox'> | null | undefined) => thread?.sandbox?.box_id ?? null

/** The sandbox has a screen. Its daemon says so, and one without says nothing. */
export const hasDesktop = (thread: Pick<Thread, 'sandbox'> | null | undefined): boolean => {
  const id = boxOf(thread)
  return !!id && (REMOTE_SCREENS ? !!state.desktops[id] : !!thread?.sandbox?.screen)
}
/** What its screen is kept by. */
export const desktopId = (thread: Pick<Thread, 'id' | 'sandbox'> | null | undefined): string | null => (thread?.sandbox?.screen === 'own' ? thread.id : boxOf(thread))

export const useScreen = (id: string | null): RemoteScreen | undefined => { const remote = useRemote(); return id ? remote.desktops[id] ?? remote.phoneScreens[id] : undefined }

function change(id: string, patch: Partial<RemoteScreen>) {
  const key = state.desktops[id] ? 'desktops' : 'phoneScreens'
  const screen = state[key][id]
  if (screen) setRemote({ [key]: { ...state[key], [id]: { ...screen, ...patch } } })
}
export const takeControl = (id: string) => { change(id, { mine: true }); keeper(id)?.take?.(id) }
export const handBack = (id: string) => { change(id, { mine: false }); keeper(id)?.give?.(id) }
export const toggleSound = (id: string) => { const on = state.desktops[id]?.sound !== 'muted'; change(id, { sound: on ? 'muted' : 'on' }); keeper(id)?.mute?.(id, on) }
export const resizeScreen = (id: string, size: Size) => keeper(id)?.resize(id, size)
export const wake = (id: string) => keeper(id)?.wake(id)
export const reconnect = (id: string) => keeper(id)?.reconnect(id)
export const startPhone = (id: string) => phoneKeeper()?.start(id)
export const stopPhone = (id: string) => phoneKeeper()?.stop(id)
export const pressPhone = (id: string, button: PhoneButton) => phoneKeeper()?.press(id, button)
export const setPhone = (id: string, settings: PhoneSettings) => phoneKeeper()?.set(id, settings)
export const lookAtPhone = (id: string) => phoneKeeper()?.look?.(id)
export const shootPhone = (id: string, threadId: string) => phoneKeeper()?.shoot?.(id, threadId)
export const fixHost = (id: string, need?: Need) => phoneKeeper()?.fix(id, need)

/** Shows `phone` in the thread's panel. Picking one that is off starts it, unless that starts a Mac too: it says what that costs first. */
export function pickPhone(threadId: string, phone: Phone) {
  keepPhone(threadId, phone.id)
  if (!phone.on && !(phone.place.price && phone.place.asleep)) startPhone(phone.id)
}
/** The panel stays with a phone it has shown, whatever a slower machine still brings. */
export function keepPhone(threadId: string, phoneId: string) {
  if (state.picked[threadId] === phoneId && !state.asked[threadId]) return
  setRemote({ picked: { ...state.picked, [threadId]: phoneId }, asked: { ...state.asked, [threadId]: undefined } })
}
export const askSetup = (threadId: string, host: string, need: Need) => setRemote({ asked: { ...state.asked, [threadId]: { host, need } } })

/** While it floats a phone is there to be watched, so an agent gets it back. */
export function floatPhone(threadId: string, phoneId: string) { handBack(phoneId); setRemote({ floating: { threadId, phoneId } }) }
export const landPhone = () => setRemote({ floating: null })
