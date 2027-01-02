// Kybern Connect on the desktop, the pure part: when it is offered, where a sign-in stands, and what a device or computer of the
// account is called. The daemon does the work (`docs/design/connect.md`); `store.ts` follows it.
import { lastSeen } from '../machines/format.ts'
import { osName } from '../settings/machinesModel.ts'
import type { ConnectDevice, ConnectInviteResult, ConnectStatus } from '../../../../packages/kybern-client/src/types.ts'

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
  | { kind: 'browser'; url: string; code: string }
  /** `link` is null until the daemon made one. */
  | { kind: 'scan'; link: ConnectInviteResult | null }
  /** `name`: what connected, or null for this computer itself, on an account that has a phone already. */
  | { kind: 'connected'; name: string | null }
  | { kind: 'problem'; error: unknown }

export interface FlowInput {
  status: ConnectStatus
  /** "Continue with GitHub" was pressed here and the daemon hasn't answered. */
  starting: boolean
  /** What went wrong here: a call that failed, or how the sign-in ended. */
  error: unknown
  link: ConnectInviteResult | null
  /** The devices that were on the account when the code came up. */
  before: ReadonlySet<string> | null
  /** It was opened to add a phone, so the code shows also when the account has one. */
  adding: boolean
}

export function stepOf({ status, starting, error, link, before, adding }: FlowInput): Step {
  if (status.sign_in) return { kind: 'browser', url: status.sign_in.url, code: status.sign_in.code }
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

/** "Android · last seen 2h ago"; a device that was there in the last minutes is "active now". */
export function deviceDetail(device: Pick<ConnectDevice, 'os' | 'last_active_at'>, now = Date.now()): string {
  const at = Date.parse(device.last_active_at)
  const active = Number.isFinite(at) && now - at < 3 * 60_000 ? 'active now' : lastSeen(Number.isFinite(at) ? at : undefined, now)
  const os = MOBILE_OS[device.os.toLowerCase()] ?? osName(device.os)
  return os ? `${os} · ${active}` : `${active[0]!.toUpperCase()}${active.slice(1)}`
}
const MOBILE_OS: Record<string, string> = { android: 'Android', ios: 'iOS' }

/** "Pixel 9", "Pixel 9 and Studio PC", "Pixel 9 and 2 others". */
export function joinedNames(names: readonly string[]): string {
  if (names.length <= 2) return names.join(' and ')
  return `${names[0]} and ${names.length - 1} others`
}
