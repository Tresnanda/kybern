// Kybern Connect on the desktop, the pure part: when it is offered, where a sign-in stands, and what a device or computer of the
// account is called. The daemon does the work (`docs/design/connect.md`); `store.ts` follows it.
import type { ConnectAccount, ConnectInviteResult, ConnectStatus, ConnectWaiting } from '../../../../packages/kybern-client/src/types.ts'

/** How the one offer was answered: signed in from it, or "Not now". */
export type OfferChoice = 'signed-in' | 'later'

export interface OfferInput {
  /** This person answered the offer before, in setup or in the notice. */
  choice: OfferChoice | null
  /** `null` until the daemon answers, `false` when it has no Connect. */
  status: Pick<ConnectStatus, 'allowed' | 'account'> | null | false
}
/** Whether setup has the step and an existing person gets the notice. `record`: signed in already, so there is nothing to offer, ever. */
export function offerConnect({ choice, status }: OfferInput): 'offer' | 'record' | 'none' {
  if (choice || !status || !status.allowed) return 'none'
  return status.account ? 'record' : 'offer'
}

/** What the scene shows, whoever opened it (setup, the notice, Settings). */
export type Step =
  | { kind: 'offer'; busy: boolean }
  | { kind: 'browser'; url: string }
  /** By link, where the browser is on another computer than the daemon: who signed in there has to be the person here. */
  | { kind: 'question'; account: ConnectAccount; busy: boolean }
  /** Then one of the account's computers (`machines`, by name) has to allow this one. It shows the same `code`. */
  | { kind: 'allow'; code: string; machines: string[] }
  /** `link` is null until the daemon made one. */
  | { kind: 'scan'; link: ConnectInviteResult | null }
  /** `name`: what connected, or null for this computer itself, on an account that has a phone already. */
  | { kind: 'connected'; name: string | null }
  | { kind: 'problem'; error: unknown }

export interface FlowInput {
  status: ConnectStatus
  /** "Continue with GitHub" was pressed here and the daemon hasn't answered. */
  starting: boolean
  /** "Is this you?" was answered with yes and the daemon hasn't answered. */
  answering: boolean
  /** What went wrong here: a call that failed, or how the sign-in ended. */
  error: unknown
  link: ConnectInviteResult | null
  /** The devices that were on the account when the code came up. */
  before: ReadonlySet<string> | null
  /** It was opened to add a phone, so the code shows also when the account has one. */
  adding: boolean
}

export function stepOf({ status, starting, answering, error, link, before, adding }: FlowInput): Step {
  if (status.sign_in) {
    const { url, signed_in, allow } = status.sign_in
    return allow ? { kind: 'allow', ...allow } : signed_in ? { kind: 'question', account: signed_in, busy: answering } : { kind: 'browser', url }
  }
  if (starting) return { kind: 'offer', busy: true }
  if (status.account) {
    const added = before && status.devices.find((device) => !before.has(device.id))
    if (added) return { kind: 'connected', name: added.name }
    if (!adding && status.devices.length) return { kind: 'connected', name: null }
    return error ? { kind: 'problem', error } : { kind: 'scan', link }
  }
  return error ? { kind: 'problem', error } : { kind: 'offer', busy: false }
}

/** A code is replaced this long before it runs out, so that one scanned at the last moment still works. */
export const RENEW_BEFORE_MS = 45_000
/** When to ask for the next code. One that is about to run out, or ran out while the computer slept, is replaced at once. */
export const renewIn = (link: Pick<ConnectInviteResult, 'expires_at'>, now: number): number => Math.max(0, Date.parse(link.expires_at) - now - RENEW_BEFORE_MS)

/** A name somebody gave, short enough for a headline. */
export const shortName = (name: string, max = 40) => ([...name].length > max ? `${[...name].slice(0, max - 1).join('').trimEnd()}…` : name)

/** "Pixel 9", "Pixel 9 and Studio PC", "Pixel 9 and 2 others". */
export function joinedNames(names: readonly string[]): string {
  if (names.length <= 2) return names.join(' and ')
  return `${names[0]} and ${names.length - 1} others`
}

// ---- what waits for an answer ----

/** Who waits, the longest first: one that comes later never takes the place of the one on screen. */
export const inTurn = (waiting: readonly ConnectWaiting[]): ConnectWaiting[] => [...waiting].sort((a, b) => Date.parse(a.asked_at) - Date.parse(b.asked_at))
/** One question: the same device with another code is a new one. */
export const questionOf = ({ kind, device_id, code }: ConnectWaiting) => `${kind} ${device_id} ${code}`

/** An answer came too late: what to say, with the status as it is now. Null where the person has what they wanted. */
export function tooLate({ kind, device_id }: ConnectWaiting, name: string, allow: boolean, status: Pick<ConnectStatus, 'waiting' | 'machines'> | null): { title: string; description: string } | null {
  if (status?.waiting.some((other) => other.kind === kind && other.device_id === device_id)) return { title: `${name} shows a new code now`, description: 'Nothing was decided. Check the code again.' }
  if (kind === 'join' && status?.machines.some((machine) => machine.id === device_id)) return allow ? null : { title: `${name} was added on another computer`, description: 'Remove it in Settings → Machines if you don’t know it.' }
  if (!allow) return null
  return { title: `${name} isn’t waiting any more`, description: kind === 'join' ? 'To add it, run kybern connect on it again.' : 'To allow it, open Kybern on it again.' }
}
