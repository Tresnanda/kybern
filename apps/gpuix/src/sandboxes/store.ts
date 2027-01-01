// Sandboxes on the machine this window is connected to: the services with an API key, each agent's one sign-in, the GitHub
// login and the sizes, read when the app connects and after every change. Nothing here exists for a daemon without
// `sandboxes.v1`, or while the daemon's own setting is off: `useSandboxesOn` is the one gate every surface asks.
// Which threads are in a sandbox is on the threads themselves (`Thread.sandbox`).
// A thread another machine keeps starts and runs its sandbox from there, with that machine's services, sign-ins and sizes:
// `useSandboxSource(home)` is the one place that says whose they are (`sandboxHomeOf`), as the phone's `sandboxSignIns.ts`.
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { asError } from '../../../../packages/kybern-client/src/problem.ts'
import type { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import type { DeleteSandboxAsk } from '../../../../packages/kybern-client/src/sandboxRecovery.ts'
import {
  SANDBOX_CONNECT_CHANGED_NOTIFICATION, SANDBOX_SIGN_IN_CHANGED_NOTIFICATION, SANDBOXES_FEATURE,
  type MachineId, type ProjectId, type ProviderKind, type SandboxConnectFlow, type SandboxGithub, type SandboxServiceInfo, type SandboxSignIn, type SandboxSignInFlow, type SandboxSignInPreference, type SandboxSizeInfo, type Settings, type Thread, type ThreadId, type SandboxSystem,
} from '../../../../packages/kybern-client/src/types.ts'
import { useMachineLive } from '../machines/away.ts'
import { machineHub } from '../machines/index.ts'
import { getClient, requireClient, requireThreadClient, useApp } from '../state.ts'
import type { SandboxThread } from './actions.ts'
import type { KeptSandbox } from './list.ts'

/** What is open over the window. */
export type SandboxSheet =
  | { kind: 'new'; system?: SandboxSystem }
  /** `project`: of the machine `home`. `panel`: the Phone panel that shows it. */
  | { kind: 'new_iphone'; project: ProjectId; home: SandboxHome; panel: string }
  | { kind: 'connect'; service: string }
  /** `row`: the agent's own row is in sight and shows how it went. */
  | { kind: 'sign_in'; agent: ProviderKind; method?: 'api_key'; row?: true; machineId?: MachineId }
  | { kind: 'github_token' }
  /** `titles`: of the threads whose sandboxes are left there; none when only the one kept ready is. */
  | { kind: 'disconnect'; service: string; titles: string[] }
  | { kind: 'delete'; thread: SandboxThread; ask: DeleteSandboxAsk }
  /** One that no thread is in. */
  | { kind: 'delete_unused'; item: KeptSandbox; ask: { title: string; body: string; confirm: string } }
  | { kind: 'leave_unsaved'; thread: Thread; ask: { title: string; body: string; keep: string; confirm: string } }

interface State {
  /** The daemon can do it and its setting is on. */
  on: boolean
  services: SandboxServiceInfo[]
  signIns: SandboxSignIn[]
  github: SandboxGithub | null
  sizes: Record<string, SandboxSizeInfo[]>
  /** Services and sign-ins were read at least once from this daemon. */
  loaded: boolean
  error: Error | null
  flow: SandboxSignInFlow | null
  /** The service the open sheet connects in the browser. */
  connecting: SandboxConnectFlow | null
  /** The two setup steps in a dialog, for a sandbox chosen before anything was set up. */
  setup: { then: () => void } | null
  sheet: SandboxSheet | null
  /** When a service (`service:boat`), an agent (`agent:codex`) or GitHub (`github`) was last connected or signed in from here. */
  mended: Record<string, number>
  /** The machine of the sign-in in `flow`; unset for this computer. */
  flowHome?: MachineId
  /** What other machines have, read while a thread or a draft of theirs is on screen. */
  elsewhere: Record<MachineId, SandboxSource>
}

/** Where a sandbox starts from: the services, the agents' sign-ins and the sizes of one machine's daemon. */
export interface SandboxSource {
  services: SandboxServiceInfo[]
  signIns: SandboxSignIn[]
  sizes: Record<string, SandboxSizeInfo[]>
  loaded: boolean
  error: Error | null
}
/** The machine whose daemon starts a sandbox; unset for this computer. */
export type SandboxHome = MachineId | undefined

const EMPTY: State = { on: false, services: [], signIns: [], github: null, sizes: {}, loaded: false, error: null, flow: null, connecting: null, setup: null, sheet: null, mended: {}, elsewhere: {} }
const UNREAD: SandboxSource = Object.freeze({ services: [], signIns: [], sizes: {}, loaded: false, error: null })
let state: State = EMPTY
const listeners = new Set<() => void>()
const emit = (patch: Partial<State>) => { state = { ...state, ...patch }; for (const listener of listeners) listener() }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
export const useSandboxes = <T,>(pick: (s: State) => T): T => useSyncExternalStore(subscribe, () => pick(state))
export const getSandboxes = () => state

/** Threads can run in a sandbox here. Everything about sandboxes is hidden without it. */
export function useSandboxesOn(): boolean {
  const on = useSandboxes((s) => s.on)
  return useApp((s) => s.status === 'open') && on
}

/** The machine that keeps a thread, whose daemon its sandbox runs from; unset for this computer. */
export function sandboxHomeOf(thread: { machineId?: MachineId } | null | undefined): SandboxHome {
  const id = thread?.machineId
  return id && id !== machineHub().localMachineId ? id : undefined
}

/** One machine's services, sign-ins and sizes: this computer's (`home` unset), or another's, read while this is mounted. */
export function useSandboxSource(home: SandboxHome): SandboxSource {
  const live = useMachineLive(home)
  useEffect(() => (home && live ? followElsewhere(home) : undefined), [home, live])
  const there = useSandboxes((s) => (home ? s.elsewhere[home] ?? UNREAD : null))
  // This computer's, field by field: a sheet or a flow changing doesn't redraw the composer.
  const services = useSandboxes((s) => s.services), signIns = useSandboxes((s) => s.signIns), sizes = useSandboxes((s) => s.sizes)
  const loaded = useSandboxes((s) => s.loaded), error = useSandboxes((s) => s.error)
  return useMemo(() => there ?? { services, signIns, sizes, loaded, error }, [there, services, signIns, sizes, loaded, error])
}
/** `useSandboxSource` outside render. */
export const sandboxSourceOf = (home: SandboxHome): SandboxSource => (home ? state.elsewhere[home] ?? UNREAD : state)

/** The Sandboxes page has something to show: threads can run in a sandbox here, or another machine keeps one that does. */
export function useSandboxesPage(): boolean {
  const elsewhere = useApp((s) => s.threads.some((thread) => !!thread.sandbox))
  return useSandboxesOn() || elsewhere
}

// ---- following the daemon ----

let followed: KybernClient | null = null
let stopFollowing = () => {}

/** Once per connection (`App.tsx`). */
export function startSandboxes() {
  const client = getClient()
  if (!client?.info) return
  if (client === followed) { catchUpConnecting(); return }
  stopFollowing()
  followed = client
  emit({ ...EMPTY, elsewhere: state.elsewhere })
  if (!client.info.features?.includes(SANDBOXES_FEATURE)) { stopFollowing = () => {}; return }
  const adopt = (settings: Settings | undefined) => {
    if (client !== getClient() || !settings) return
    const on = !!settings.sandboxes?.enabled
    if (on === state.on) return
    emit({ on })
    if (on) void refreshSandboxes()
  }
  const offs = [
    client.onNotification('settings.changed', (params) => adopt((params as { settings?: Settings } | null)?.settings)),
    client.onNotification(SANDBOX_SIGN_IN_CHANGED_NOTIFICATION, (params) => { if (client === getClient()) adoptFlow(params as SandboxSignInFlow, undefined) }),
    client.onNotification(SANDBOX_CONNECT_CHANGED_NOTIFICATION, (params) => { if (client === getClient()) adoptConnecting(params as SandboxConnectFlow) }),
  ]
  stopFollowing = () => { for (const off of offs) off() }
  void client.call('settings.get', {}).then(adopt, () => {})
}

/** Read everything again. `check` also asks each service whether its key still works. `home`: another machine's instead. */
export async function refreshSandboxes(check = false, home?: SandboxHome) {
  if (home) return refreshElsewhere(home)
  const client = getClient()
  if (!client || !state.on) return
  const mine = () => client === getClient()
  try {
    const [services, signIns] = await Promise.all([client.call('sandboxes.services.list', check ? { check } : {}), client.call('sandbox.sign_ins.list', {})])
    if (mine()) emit({ services: services.services, signIns: signIns.sign_ins, loaded: true, error: null })
    for (const service of services.services) if (service.connected) void loadSizes(service.id)
  } catch (error) { if (mine()) emit({ error: asError(error) }) }
  void client.call('sandbox.github.get', check ? { check } : {}).then((github) => { if (mine()) emit({ github }) }, () => {})
}

const sizeLoads = new Set<string>()
/** A service's sizes, once per connection: they are asked at the service. */
async function loadSizes(service: string, home?: SandboxHome) {
  const client = home ? clientOrNull(home) : getClient()
  const key = `${home ?? ''}:${service}`
  if (!client || sandboxSourceOf(home).sizes[service] || sizeLoads.has(key)) return
  sizeLoads.add(key)
  try {
    const { sizes } = await client.call('sandboxes.sizes', { service })
    if (home) patchElsewhere(home, (now) => ({ sizes: { ...now.sizes, [service]: sizes } }))
    else if (client === getClient()) emit({ sizes: { ...state.sizes, [service]: sizes } })
  } catch { /* The picker offers the service's usual size without a price. */ } finally { sizeLoads.delete(key) }
}

/** Ask again for sizes a service didn't answer with, for the picker that is about to show them. */
export const loadMissingSizes = (home?: SandboxHome) => { for (const service of sandboxSourceOf(home).services) if (service.connected) void loadSizes(service.id, home) }

// ---- another machine's ----

/** Another machine's client, or `null` while it is away. */
const clientOrNull = (home: MachineId): KybernClient | null => { try { return requireThreadClient(null, home) } catch { return null } }
const clientOf = (home: SandboxHome): KybernClient => (home ? requireThreadClient(null, home) : requireClient())
const patchElsewhere = (home: MachineId, patch: (now: SandboxSource) => Partial<SandboxSource>) => {
  const now = state.elsewhere[home] ?? UNREAD
  emit({ elsewhere: { ...state.elsewhere, [home]: { ...now, ...patch(now) } } })
}
const reading = new Set<MachineId>()
async function refreshElsewhere(home: MachineId) {
  const client = clientOrNull(home)
  if (!client || reading.has(home)) return
  reading.add(home)
  try {
    const [services, signIns] = await Promise.all([client.call('sandboxes.services.list', {}), client.call('sandbox.sign_ins.list', {})])
    patchElsewhere(home, () => ({ services: services.services, signIns: signIns.sign_ins, loaded: true, error: null }))
    for (const service of services.services) if (service.connected) void loadSizes(service.id, home)
  } catch (error) { patchElsewhere(home, () => ({ error: asError(error) })) } finally { reading.delete(home) }
}
/** Read another machine's now and after each change it tells of, until the returned stop. */
function followElsewhere(home: MachineId): () => void {
  const client = clientOrNull(home)
  if (!client) return () => {}
  const offs = [
    client.onNotification('settings.changed', () => void refreshElsewhere(home)),
    client.onNotification(SANDBOX_SIGN_IN_CHANGED_NOTIFICATION, (params) => adoptFlow(params as SandboxSignInFlow, home)),
    client.onNotification(SANDBOX_CONNECT_CHANGED_NOTIFICATION, (params) => { if ((params as SandboxConnectFlow).phase === 'connected') void refreshElsewhere(home) }),
  ]
  void refreshElsewhere(home)
  return () => { for (const off of offs) off() }
}

const adoptService = (service: SandboxServiceInfo) => emit({ services: state.services.some((item) => item.id === service.id) ? state.services.map((item) => (item.id === service.id ? service : item)) : [...state.services, service] })
const adoptSignIn = (signIn: SandboxSignIn, home?: SandboxHome) => {
  const swap = (list: SandboxSignIn[]) => list.map((item) => (item.agent === signIn.agent ? signIn : item))
  if (home) patchElsewhere(home, (now) => ({ signIns: swap(now.signIns) }))
  else emit({ signIns: swap(state.signIns) })
  if (signIn.status === 'signed_in') mended(`agent:${signIn.agent}`)
}
const mended = (what: string) => emit({ mended: { ...state.mended, [what]: Date.now() } })

// ---- services ----

export async function connectService(service: string, apiKey: string) {
  const { service: connected } = await requireClient().call('sandboxes.services.connect', { service, api_key: apiKey })
  adoptService(connected)
  mended(`service:${service}`)
  // Whose sign-ins the agents use depends on it. Read before the sheet closes, so nobody is asked for one that is there.
  await refreshSandboxes()
}

/** The last step any connection told of. It can be ahead of the answer to the call that started it. */
let lastStep: SandboxConnectFlow | null = null
/** Goes up when a sheet starts or closes, so a start that is answered late knows that nobody waits for it. */
let attempt = 0

function adoptConnecting(flow: SandboxConnectFlow) {
  lastStep = flow
  if (state.connecting?.id === flow.id) emit({ connecting: flow })
  // Another window's connection counts here too.
  if (flow.phase === 'connected' && flow.connected) { adoptService(flow.connected); mended(`service:${flow.service}`); void refreshSandboxes() }
}
/** Ask the service for a page to approve Kybern on; `State.connecting` follows from there. */
export async function startConnecting(service: string) {
  const mine = ++attempt
  emit({ connecting: null })
  const flow = await requireClient().call('sandboxes.connect.start', { service })
  if (mine !== attempt) return endConnecting(flow)
  emit({ connecting: lastStep?.id === flow.id ? lastStep : flow })
}
/** After the connection to the daemon was gone: the step that was told meanwhile. */
function catchUpConnecting() {
  const flow = state.connecting
  const client = getClient()
  if (!flow || !client || client.status !== 'open') return
  void client.call('sandboxes.connect.get', { id: flow.id }).then((now) => { if (client === getClient()) adoptConnecting(now) },
    // The daemon started again and forgot it: back to the first step.
    () => { if (state.connecting?.id === flow.id) emit({ connecting: { ...flow, phase: 'canceled', page: undefined, code: undefined } }) })
}
/** Closing the sheet, or pasting a key instead, ends a connection that still waits. */
export function leaveConnecting() {
  attempt++
  const flow = state.connecting
  if (!flow) return
  emit({ connecting: null })
  endConnecting(flow)
}
function endConnecting(flow: SandboxConnectFlow) {
  if (flow.phase === 'starting' || flow.phase === 'waiting' || flow.phase === 'checking') void getClient()?.call('sandboxes.connect.cancel', { id: flow.id }).catch(() => {})
}

/** Without `leave`, sandboxes that are still there stop it: they are the answer. */
export async function disconnectService(service: string, leave = false): Promise<{ threads: ThreadId[]; prepared: number } | null> {
  const result = await requireClient().call('sandboxes.services.disconnect', { service, ...(leave ? { leave_boxes: true } : {}) })
  if (!result.disconnected) return { threads: result.threads ?? [], prepared: result.prepared }
  if (state.sheet?.kind === 'disconnect') showSandboxSheet(null)
  const { [service]: _gone, ...sizes } = state.sizes
  emit({ sizes })
  await refreshSandboxes()
  return null
}

// ---- agents ----
// `home`: the machine whose sandboxes use the sign-in; unset for this computer.

export async function setAgentKey(agent: ProviderKind, key: string, variable?: string, home?: SandboxHome) {
  adoptSignIn(await clientOf(home).call('sandbox.sign_ins.set_key', { agent, key, ...(variable ? { variable } : {}) }), home)
}
export async function chooseAgentAccount(agent: ProviderKind, account?: string, home?: SandboxHome) {
  adoptSignIn(await clientOf(home).call('sandbox.sign_ins.use_account', { agent, ...(account ? { account } : {}) }), home)
}
/** Whose sign-in new sandboxes use for `agent`: the service's where it has one, or always Kybern's. */
export async function preferSignIn(agent: ProviderKind, prefer: SandboxSignInPreference, home?: SandboxHome) {
  adoptSignIn(await clientOf(home).call('sandbox.sign_ins.prefer', { agent, prefer }), home)
}
export async function removeAgentSignIn(agent: ProviderKind) {
  adoptSignIn(await requireClient().call('sandbox.sign_ins.remove', { agent }))
}

function adoptFlow(flow: SandboxSignInFlow, home: SandboxHome) {
  // Only the one that is on screen; another window's sign-in shows when the list is read again.
  if (state.flow?.id === flow.id && state.flowHome === home) emit({ flow })
  if (flow.phase === 'signed_in') { mended(`agent:${flow.agent}`); void refreshSandboxes(false, home) }
}
export async function startAgentSignIn(agent: ProviderKind, home?: SandboxHome): Promise<SandboxSignInFlow> {
  emit({ flow: null, flowHome: home })
  const flow = await clientOf(home).call('sandbox.sign_ins.start', { agent })
  if (state.flowHome === home) emit({ flow })
  return flow
}
export async function submitSignInCode(id: string, code: string) {
  const home = state.flowHome
  adoptFlow(await clientOf(home).call('sandbox.sign_ins.submit_code', { id, code }), home)
}
export async function choosePlan(id: string, plan: number) {
  const home = state.flowHome
  adoptFlow(await clientOf(home).call('sandbox.sign_ins.choose_plan', { id, plan }), home)
}
/** Closing the sheet ends a sign-in that still waits. */
export function leaveAgentSignIn() {
  const flow = state.flow, home = state.flowHome
  if (!flow) return
  emit({ flow: null, flowHome: undefined })
  if (flow.phase === 'starting' || flow.phase === 'waiting' || flow.phase === 'choosing') void (home ? clientOrNull(home) : getClient())?.call('sandbox.sign_ins.cancel', { id: flow.id }).catch(() => {})
}

// ---- GitHub ----

export async function setGithub(enabled: boolean) {
  const before = state.github
  if (before) emit({ github: { ...before, enabled } })
  try { emit({ github: await requireClient().call('sandbox.github.set', { enabled }) }) } catch (error) { emit({ github: before }); throw error }
  // It also decides whether a service's own sign-ins are used that would bring a GitHub login.
  void refreshSandboxes()
}
export async function setGithubToken(token: string) { emit({ github: await requireClient().call('sandbox.github.set_token', { token }) }); mended('github') }
export async function removeGithubToken() { emit({ github: await requireClient().call('sandbox.github.remove_token', {}) }) }

// ---- what is open ----

export const showSandboxSheet = (sheet: SandboxSheet | null) => emit({ sheet })
/** The two steps over the page the person is on; `then` runs when they are done and the person goes on. */
export const openSandboxSetup = (then: () => void) => emit({ setup: { then } })
export const closeSandboxSetup = () => emit({ setup: null })
