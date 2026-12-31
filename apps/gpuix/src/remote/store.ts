// The screens the app shows and what a person does with them. What fills it is a `RemoteSource`: made-up data now, the daemon once
// there is a stream. Threads that share a sandbox share one screen, so a desktop is kept by its box.
import { useSyncExternalStore, type ComponentType } from 'react'
import type { Thread } from '../../../../packages/kybern-client/src/types.ts'
import { REMOTE_SCREENS } from './flag.ts'
import { firstPhone, type Phone, type RemoteScreen, type Size } from './model.ts'

/** Draws the newest frame of a screen in a box of this size: a still picture now, the video once there is a stream. */
export type Picture = ComponentType<{ width: number; height: number; screen: Size }>

export interface RemoteState {
  desktops: Readonly<Record<string, RemoteScreen>>
  phones: readonly Phone[]
  /** The screens of the phones that are on. */
  phoneScreens: Readonly<Record<string, RemoteScreen>>
  /** The phone a thread shows, once the person picked one. */
  picked: Readonly<Record<string, string>>
  pictures: Readonly<Record<string, Picture>>
}

/** What the person asks of the machine behind a screen. */
export interface RemoteSource {
  wake(id: string): void
  start(phoneId: string): void
  stop(phoneId: string): void
  reconnect(id: string): void
  /** Give a desktop another resolution. */
  resize(id: string, size: Size): void
}

let state: RemoteState = { desktops: {}, phones: [], phoneScreens: {}, picked: {}, pictures: {} }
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

export function usePhone(thread: Pick<Thread, 'id' | 'sandbox'>, machineId: string | undefined): Phone | undefined {
  const { phones, picked } = useRemote()
  return phones.find((phone) => phone.id === picked[thread.id]) ?? firstPhone(phones, boxOf(thread) ?? machineId)
}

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

/** Shows `phone` in the thread's panel. Picking one that is off starts it. */
export function pickPhone(threadId: string, phone: Phone) {
  setRemote({ picked: { ...state.picked, [threadId]: phone.id } })
  if (!phone.on) startPhone(phone.id)
}
