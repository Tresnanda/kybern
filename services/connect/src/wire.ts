/** What goes over the wire, as in docs/design/connect.md. */

export type Kind = 'machine' | 'device'
/** How a sign-in goes on after GitHub: back to the app on the same device, or by a yes where the link came from. */
export type Way = 'phone' | 'desktop' | 'link'

export type Join = {
  kind: Kind
  id: string
  name: string
  os: string
  signing_key: string
  connect_key: string
  cert?: string
}

export type Account = { id: string; login: string }
export type Machine = {
  id: string
  name: string
  os: string
  signing_key: string
  connect_key: string
  cert: string
  added_at: string
  last_active_at: string
  online: boolean
  /** It came by link and no computer of the account allowed it, or one like that brought it. */
  unconfirmed?: true
}
/** A computer that somebody has to allow before it is on the account. */
export type Waiting = {
  id: string
  name: string
  os: string
  signing_key: string
  connect_key: string
  code: string
  asked_at: string
  expires_at: string
}
export type Device = Omit<Machine, 'cert' | 'online'>
export type Directory = { revision: number; account: Account; machines: Machine[]; devices: Device[]; waiting?: Waiting[] }
export type Joined = { account: Account; directory: Directory }

const status = {
  bad_request: 400,
  unauthorized: 401,
  not_found: 404,
  expired: 410,
  used: 409,
  id_taken: 409,
  too_many_machines: 409,
  too_many_devices: 409,
  sign_up_off: 403,
  relay_off: 503,
  person_limit: 429,
  service_limit: 503,
  rate_limited: 429,
  refused: 403,
  too_many_waiting: 409,
  // Not in the contract's list: the service itself failed. Trying again later is right.
  unavailable: 503,
} as const

export type Code = keyof typeof status
export const isCode = (value: string): value is Code => Object.hasOwn(status, value)

/** Close codes of the relay socket. */
export const close = {
  hostRemoved: 1001,
  tryLater: 1013,
  replaced: 4001,
  removed: 4003,
  personLimit: 4004,
  serviceLimit: 4005,
  relayOff: 4006,
  badMessage: 4007,
  tooManyPeers: 4008,
} as const

/** Thrown in the Worker, answered as `{"error":{"code"}}`. */
export class Refusal extends Error {
  readonly code: Code
  readonly status: number
  constructor(code: Code, as: number = status[code]) {
    super(code)
    this.code = code
    this.status = as
  }
}

export const refuse = (code: Code, as?: number): Response => {
  const { status } = new Refusal(code, as)
  return answer({ error: { code } }, status)
}

export const answer = (body: unknown, as = 200): Response =>
  new Response(JSON.stringify(body), {
    status: as,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  })

const ID = /^[A-Za-z0-9._:-]{1,80}$/
/** Ids are keys of plain objects here, so the few words every object already answers to are no ids. */
export const isId = (value: unknown): value is string => typeof value === 'string' && ID.test(value) && !(value in Object.prototype)

/**
 * A name as people may see it: no control characters, and none of the invisible ones that reorder text, which could make
 * the sign-in page say something else. The joiner inside emoji stays.
 */
export function cleanName(value: unknown, most = 80): string | undefined {
  if (typeof value !== 'string' || value.length > 1000) return undefined
  const clean = value.replace(/(?!\u200d)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu, ' ').replace(/\s+/g, ' ').trim()
  return [...clean].length <= most ? clean : undefined
}
