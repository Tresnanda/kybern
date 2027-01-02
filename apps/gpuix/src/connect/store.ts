// Kybern Connect as this app sees it: the status of the daemon the app is at, followed while the connection is open, and the calls.
// Its machines go to the machine hub (`followAccount`), what signed in and what waits go to `notices.tsx`.
import { useEffect } from 'react'
import { CONNECT_CHANGED_NOTIFICATION, CONNECT_FEATURE, type ConnectInviteResult, type ConnectKind, type ConnectSetParams, type ConnectStatus, type ConnectWaiting } from '../../../../packages/kybern-client/src/types.ts'
import type { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import { machineHub } from '../machines/index.ts'
import { createStore } from '../onboarding/store.ts'
import { writeClipboardText } from '../platform/os.ts'
import { toastProblem } from '../problems/toast.ts'
import { openExternal } from '../settings/external.ts'
import { activeEnvironment, environmentKey } from '../shell/environment.ts'
import { toast } from '../shell/toasts.tsx'
import { getClient, requireClient } from '../state.ts'
import { stepOf, type Step } from './model.ts'

interface ConnectState {
  /** `null` until the daemon answered, `false` when it has no Connect. */
  status: ConnectStatus | null | false
}
export const connectStore = createStore<ConnectState>({ status: null })
export const useConnect = (): ConnectStatus | null => connectStore.use((s) => s.status || null)

let owner: KybernClient | null = null
let environment = ''
let stop: (() => void) | undefined

/** Follow the daemon the app is at. Called by the app shell whenever its connection changes. */
export function startConnect() {
  const client = getClient()
  if (client === owner && environment === environmentKey()) return
  stop?.()
  stop = undefined
  owner = client
  environment = environmentKey()
  connectStore.set({ status: null })
  resetFlow()
  if (!client) return
  const off = [
    client.onNotification(CONNECT_CHANGED_NOTIFICATION, (params) => { if (getClient() === client) take(params as ConnectStatus) }),
    client.onStatus((status) => { if (status === 'open') void refreshConnect() }),
  ]
  stop = () => { for (const end of off) end() }
  if (client.status === 'open') void refreshConnect()
}

function take(status: ConnectStatus | false) {
  connectStore.set({ status })
  if (!status) return
  // The machine hub adopts this connection first; until then it has no machine to go through.
  void adopted().then(() => machineHub().followAccount(status.allowed && status.account ? status.machines : null))
  followFlow(status)
}

/** The hub's copy of this connection is in place (`state.ts` `primaryOpened`), or it took too long and the next change tries again. */
async function adopted() {
  const hub = machineHub()
  if (hub.localMachineId) return
  await new Promise<void>((resolve) => {
    const done = () => { clearTimeout(timer); off(); resolve() }
    const timer = setTimeout(done, 10_000)
    const off = hub.onMachinesChanged(() => { if (hub.localMachineId) done() })
  })
}

/** Read the status again. The daemon also looks at the account's list then, which says who is active. */
export async function refreshConnect(): Promise<void> {
  const client = getClient()
  if (!client || client.status !== 'open') return
  if (!client.info?.features?.includes(CONNECT_FEATURE)) return take(false)
  try {
    const status = await client.call('connect.status', {})
    if (getClient() === client) take(status)
  } catch { /* The next change, or the next look, brings it. */ }
}

/** Keep the list fresh while a page shows it. */
export function useFreshConnect() {
  useEffect(() => { void refreshConnect() }, [])
}

// ---- the calls ----

const call = () => requireClient()
export const setConnect = (params: ConnectSetParams) => call().call('connect.set', params).then(() => {})
export const removeFromConnect = (kind: ConnectKind, id: string) => call().call('connect.remove', { kind, id }).then(() => {})
/** `code`: what the person compared. If something else waits by now, nothing is decided. */
export const decideDevice = ({ device_id, code }: ConnectWaiting, allow: boolean) => call().call('connect.decide', { device_id, allow, code }).then(() => {})
export const signOutOfConnect = () => call().call('connect.sign_out', {}).then(() => {})
export const deleteConnectAccount = () => call().call('connect.account.delete', {}).then(() => {})
/** "Try again" of a `connect_*` problem: ask the service again, also after it said to stop for the day. */
export const tryConnectAgain = () => setConnect({ try_again: true })

// ---- one sign-in, whoever shows it ----

/** The scene in a sheet over the app: the notice for existing people, a sign-in from Settings or from a problem, a phone to add, or the
 *  sign-in that adding a computer starts with. */
export type SheetKind = 'notice' | 'sign-in' | 'phone' | 'computer'
interface Flow {
  sheet: SheetKind | null
  starting: boolean
  answering: boolean
  error: unknown
  link: ConnectInviteResult | null
  before: ReadonlySet<string> | null
  /** It was started here, so closing the scene ends it. One from `kybern connect` or another window goes on. */
  started: boolean
  /** The sign-in on screen was started or taken up here, so its end is told here too. */
  signingIn: boolean
}
const IDLE: Flow = { sheet: null, starting: false, answering: false, error: null, link: null, before: null, started: false, signingIn: false }
export const connectFlow = createStore<Flow>(IDLE)
const resetFlow = () => connectFlow.reset(IDLE)

const devicesOf = (status: ConnectStatus) => new Set(status.devices.map((device) => device.id))

/** What a change of the status means for a sign-in that is on screen. */
function followFlow(status: ConnectStatus) {
  const flow = connectFlow.get()
  if (!flow.signingIn) return
  if (status.account) connectFlow.set({ signingIn: false, starting: false, answering: false, error: null, before: devicesOf(status) })
  // It ended without an account: the daemon says why.
  else if (!status.sign_in && !flow.starting) connectFlow.set({ signingIn: false, answering: false, error: status.problem ? { data: { problem: status.problem } } : null })
}

/** The browser brings the sign-in back to the daemon by itself where both are on one computer. With a daemon elsewhere it can't, so that
 *  one signs in by link, and the person is asked here whether it was them. */
const byLink = () => !activeEnvironment().local

export async function signIn() {
  if (connectFlow.get().starting) return
  const { status } = connectStore.get()
  const way = byLink()
  // One that another window started this way is taken up; closing the scene leaves it alone.
  const started = connectFlow.get().started || !status || !status.sign_in || !!status.sign_in.by_link !== way
  connectFlow.set({ starting: true, started, signingIn: true, error: null, before: null, link: null })
  try {
    const { url } = await call().call('connect.sign_in', way ? { by_link: true } : {})
    connectFlow.set({ starting: false })
    openPage(url)
    await refreshConnect()
  } catch (error) { connectFlow.set({ starting: false, signingIn: false, error }) }
}
/** The sign-in page, in the browser of the computer the person sits at. */
export function openPage(url: string) {
  openExternal(url).catch(() => toast.problem('Couldn’t open your browser', {
    id: 'connect-browser', description: byLink() ? 'Open the link in any browser.' : 'Open the link in a browser on this computer, or run kybern connect in a terminal.',
    action: { label: 'Copy link', onClick: () => void writeClipboardText(url).catch((error) => toastProblem(error, { action: 'copy the link' })) },
  }))
}
/** "Is this you?" for the account that is on screen. A no ends the sign-in and adds nothing. */
export async function answerSignIn(account_id: string, yes: boolean) {
  connectFlow.set({ answering: yes })
  try { await call().call('connect.sign_in.answer', { account_id, yes }) }
  catch (error) { toastProblem(error, { action: 'sign in with GitHub' }); await refreshConnect() }
  finally { connectFlow.set({ answering: false }) }
}
export function cancelSignIn() {
  const flow = connectFlow.get()
  if (!flow.signingIn && !flow.starting) return
  connectFlow.set({ starting: false, answering: false, started: false, signingIn: false, error: null })
  if (!flow.started) return
  void call().call('connect.sign_in.cancel', {}).catch(() => {})
}

export async function newLink() {
  const { status } = connectStore.get()
  // What is on the account now is not what this code brings.
  if (status && !connectFlow.get().before) connectFlow.set({ before: devicesOf(status) })
  try { connectFlow.set({ link: await call().call('connect.invite', {}), error: null }) }
  // A code that is still good stays up; without one the person hears why there is none.
  catch (error) { const { link } = connectFlow.get(); if (!link || Date.parse(link.expires_at) <= Date.now()) connectFlow.set({ error, link: null }) }
}

export function openConnectSheet(sheet: SheetKind) {
  const status = connectStore.get().status
  const signing = !!status && !!status.sign_in
  connectFlow.set({ ...IDLE, sheet, signingIn: signing, before: status && status.account ? devicesOf(status) : null })
  // From a button that says "Continue with GitHub" the browser opens at once, unless somebody was there already.
  if (startsAtOnce(sheet) && status && !status.account && !status.sign_in?.signed_in) void signIn()
}
/** The sheet was opened by a "Continue with GitHub", so it has no offer of its own. */
export const startsAtOnce = (sheet: SheetKind) => sheet === 'sign-in' || sheet === 'computer'
export function closeConnectSheet() {
  cancelSignIn()
  resetFlow()
}

export function useConnectStep(status: ConnectStatus, adding = false): Step {
  const flow = connectFlow.use((s) => s)
  return stepOf({ status, starting: flow.starting, answering: flow.answering, error: flow.error, link: flow.link, before: flow.before, adding })
}
