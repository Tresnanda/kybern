// Signing in to an MCP gateway server, from Settings → Tools, a thread's Sign in card or a problem's Sign in button. The daemon whose list
// holds the server starts the sign-in (`mcp.signin`) and waits for the browser's redirect on its own loopback port. The browser is on this
// computer, so when that daemon runs on another machine this computer's daemon catches the redirect for it (`mcp.signin.handoff`, as the
// page rows do with `browser.handoff`), and the page opened is the one it hands back. Where nothing can catch it (no daemon runs here, an
// older one, a busy port) the person pastes the address the browser ended on, which every surface offers while a sign-in waits.
import { useSyncExternalStore } from 'react'
import type { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import type { MachineId, McpServerEntry } from '../../../../packages/kybern-client/src/types.ts'
import { machineHub } from '../machines/index.ts'
import { toastProblem } from '../problems/toast.ts'
import { openExternal } from '../settings/external.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { getClient, requireClient } from '../state.ts'
import { beginSignIn, type SignInAccount, type SignInDeps } from './signInFlow.ts'

/** `machineId` when it names another machine than the one this window is at, else undefined. */
export function otherMachine(machineId: MachineId | null | undefined): MachineId | undefined {
  if (!machineId) return undefined
  if (machineId === getClient()?.info?.machine_id) return undefined
  try { if (machineId === machineHub().localMachineId) return undefined } catch { /* no machine set yet */ }
  return machineId
}

/** The client of the daemon that holds the server (throws the offline error naming an away machine). */
function holder(machineId: MachineId | undefined): KybernClient {
  return machineId ? machineHub().clientFor(machineId) : requireClient()
}

function depsFor(machineId: MachineId | undefined): SignInDeps {
  const local = activeEnvironment().local
  return { theirs: holder(machineId), own: machineId && local ? getClient() : null, ...(machineId ? { machineId } : {}), here: !machineId && local, open: openExternal }
}

// ---- the sign-ins waiting for the browser, shared by every surface ----

export interface PendingSignIn {
  server: string
  machineId?: MachineId
  phase: 'starting' | 'waiting'
  /** The page that was opened. */
  url: string
  caught: boolean
  /** Add account: how many accounts the server had when it began, so the sign-in ends when one more is listed. */
  adding?: { known: number }
}

/** Whether a waiting sign-in has finished, by what the server's entry says now. */
export function signInFinished(sign: PendingSignIn, entry: Pick<McpServerEntry, 'signed_in' | 'server'>): boolean {
  return sign.adding ? (entry.server.accounts?.length ?? 0) > sign.adding.known : !!entry.signed_in
}

/** The sign-in of `server` that waits, outside React. */
export function pendingSignIn(server: string, machineId?: MachineId | null): PendingSignIn | null {
  return pending.get(keyOf(server, otherMachine(machineId))) ?? null
}

let pending = new Map<string, PendingSignIn>()
const listeners = new Set<() => void>()
const signedInListeners = new Set<(server: string, machineId: MachineId | undefined) => void>()
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
const keyOf = (server: string, machineId: MachineId | undefined) => `${machineId ?? ''}\u0000${server}`
function put(key: string, value: PendingSignIn | null) {
  pending = new Map(pending)
  if (value) pending.set(key, value)
  else pending.delete(key)
  for (const listener of listeners) listener()
}

/** The sign-in of `server` (in `machineId`'s list) that waits for the browser, or null. */
export function usePendingSignIn(server: string, machineId?: MachineId | null): PendingSignIn | null {
  const key = keyOf(server, otherMachine(machineId))
  return useSyncExternalStore(subscribe, () => pending.get(key) ?? null)
}

/** Runs after a sign-in finished here (a pasted address, or Sign in on a server that was signed in already). */
export function onSignedIn(listener: (server: string, machineId: MachineId | undefined) => void): () => void {
  signedInListeners.add(listener)
  return () => { signedInListeners.delete(listener) }
}

function signedIn(server: string, machineId: MachineId | undefined) {
  put(keyOf(server, machineId), null)
  for (const listener of signedInListeners) listener(server, machineId)
}

/** Sign in to `server` from `machineId`'s list (absent: the connected daemon's); `which` adds an account or signs one in again. A
 *  failure is shown as a toast. */
export async function signInTo(server: string, machineId?: MachineId | null, which: SignInAccount & { known?: number } = {}): Promise<void> {
  const machine = otherMachine(machineId)
  const key = keyOf(server, machine)
  if (pending.get(key)?.phase === 'starting') return
  const adding = which.addAccount ? { adding: { known: which.known ?? 0 } } : {}
  put(key, { server, ...(machine ? { machineId: machine } : {}), phase: 'starting', url: '', caught: false, ...adding })
  try {
    const started = await beginSignIn(server, depsFor(machine), which)
    if (started.signedIn) return signedIn(server, machine)
    put(key, { server, ...(machine ? { machineId: machine } : {}), phase: 'waiting', url: started.url, caught: started.caught, ...adding })
  } catch (error) {
    put(key, null)
    toastProblem(error, { action: which.addAccount ? `add an account to ${server}` : `sign in to ${server}` })
  }
}

/** Finish with the address the browser ended on. Throws when the daemon refuses it; the sign-in keeps waiting then. */
export async function finishSignIn(server: string, machineId: MachineId | null | undefined, address: string): Promise<void> {
  const machine = otherMachine(machineId)
  const result = await holder(machine).call('mcp.signin', { name: server, callback: address })
  if (result.signed_in) signedIn(server, machine)
}

/** Stop showing a waiting sign-in (Cancel, or a surface that saw it finish). */
export function forgetSignIn(server: string, machineId?: MachineId | null) {
  const key = keyOf(server, otherMachine(machineId))
  if (pending.has(key)) put(key, null)
}

export function reopenSignIn(sign: PendingSignIn) {
  if (sign.url) void openExternal(sign.url).catch((error) => toastProblem(error, { action: 'open the sign-in page' }))
}
