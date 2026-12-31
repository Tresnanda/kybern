// The screens the app shows and what a person does with them. What fills it is a `RemoteSource`: made-up data now, the daemon once
// there is a stream. Threads that share a sandbox share one screen, so a desktop is kept by its box.
import { useSyncExternalStore, type ComponentType } from 'react'
import type { Thread } from '../../../../packages/kybern-client/src/types.ts'
import { REMOTE_SCREENS } from './flag.ts'
import type { Need, Phone, PhoneButton, PhoneHost, PhoneSettings, RemoteScreen, Size } from './model.ts'

/** Draws the newest frame of a screen in a box of this size: a still picture now, the video once there is a stream. */
export type Picture = ComponentType<{ width: number; height: number; screen: Size }>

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
  /** The one fix for what a machine lacks, or another try at its helper. */
  fix(hostId: string, need?: Need): void
  reconnect(id: string): void
  /** Give a desktop another resolution. */
  resize(id: string, size: Size): void
}

let state: RemoteState = { desktops: {}, phones: [], hosts: [], phoneScreens: {}, phoneSettings: {}, picked: {}, asked: {}, floating: null, pictures: {} }
let source: RemoteSource | null = null
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

export function setRemote(patch: Partial<RemoteState>, from?: RemoteSource) {
  state = { ...state, ...patch }
  if (from) source = from
  for (const listener of listeners) listener()
}
export const getRemote = () => state
export const useRemote = () => useSyncExternalStore(subscribe, getRemote)

const boxOf = (thread: Pick<Thread, 'sandbox'> | null | undefined) => thread?.sandbox?.box_id ?? null

/** The sandbox has a screen: t3os has none, and without the fixture nothing has. */
export const hasDesktop = (thread: Pick<Thread, 'sandbox'> | null | undefined): boolean => { const id = boxOf(thread); return REMOTE_SCREENS && !!id && !!state.desktops[id] }
export const desktopId = boxOf

export const useScreen = (id: string | null): RemoteScreen | undefined => { const remote = useRemote(); return id ? remote.desktops[id] ?? remote.phoneScreens[id] : undefined }

function change(id: string, patch: Partial<RemoteScreen>) {
  const key = state.desktops[id] ? 'desktops' : 'phoneScreens'
  const screen = state[key][id]
  if (screen) setRemote({ [key]: { ...state[key], [id]: { ...screen, ...patch } } })
}
export const takeControl = (id: string) => change(id, { mine: true })
export const handBack = (id: string) => change(id, { mine: false })
export const toggleSound = (id: string) => change(id, { sound: getRemote().desktops[id]?.sound === 'muted' ? 'on' : 'muted' })
export const resizeScreen = (id: string, size: Size) => source?.resize(id, size)
export const wake = (id: string) => source?.wake(id)
export const reconnect = (id: string) => source?.reconnect(id)
export const startPhone = (id: string) => source?.start(id)
export const stopPhone = (id: string) => source?.stop(id)
export const pressPhone = (id: string, button: PhoneButton) => source?.press(id, button)
export const setPhone = (id: string, settings: PhoneSettings) => source?.set(id, settings)
export const fixHost = (id: string, need?: Need) => source?.fix(id, need)

/** Shows `phone` in the thread's panel. Picking one that is off starts it. */
export function pickPhone(threadId: string, phone: Phone) {
  keepPhone(threadId, phone.id)
  if (!phone.on) startPhone(phone.id)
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
