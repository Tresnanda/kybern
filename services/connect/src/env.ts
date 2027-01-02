import type { Account } from './account.ts'
import type { Login } from './login.ts'
import type { Meter } from './meter.ts'
import type { Room } from './room.ts'

export interface Env {
  ROOMS: DurableObjectNamespace<Room>
  ACCOUNTS: DurableObjectNamespace<Account>
  LOGINS: DurableObjectNamespace<Login>
  METER: DurableObjectNamespace<Meter>

  /** Cloudflare's rate limiter. Without the binding nothing is limited, as in local runs. */
  RATE_ADDRESS?: RateLimit
  RATE_SIGN_IN?: RateLimit
  RATE_CALLER?: RateLimit

  GITHUB_CLIENT_ID?: string
  GITHUB_CLIENT_SECRET?: string
  TICKET_KEY?: string
  /** A pretend GitHub for tests: it serves `/login/oauth/…` and `/user`. */
  GITHUB_BASE_URL?: string

  RELAY?: string
  SIGN_UP?: string
  MACHINES?: string | number
  DEVICES?: string | number
  PEERS?: string | number
  MESSAGE_BYTES?: string | number
  LEASE?: string | number
  ACCOUNT_MESSAGES?: string | number
  ACCOUNT_CONNECTIONS?: string | number
  SERVICE_MESSAGES?: string | number
}

/** A value nobody can read as a number keeps the built-in limit: a typo must not switch one off. */
const number = (value: string | number | undefined, otherwise: number): number => {
  const read = typeof value === 'string' && value.trim() === '' ? NaN : Number(value)
  return Number.isSafeInteger(read) && read >= 0 ? read : otherwise
}

export const limits = (env: Env) => ({
  machines: number(env.MACHINES, 10),
  devices: number(env.DEVICES, 32),
  peers: number(env.PEERS, 16),
  messageBytes: number(env.MESSAGE_BYTES, 1_048_576),
  lease: Math.max(1, number(env.LEASE, 1_000)),
  accountMessages: number(env.ACCOUNT_MESSAGES, 100_000),
  accountConnections: number(env.ACCOUNT_CONNECTIONS, 2_000),
  serviceMessages: number(env.SERVICE_MESSAGES, 1_500_000),
})

const keyed = (env: Env): boolean => (env.TICKET_KEY?.length ?? 0) >= 32

/** A switch is on only when it says so, and nothing works without the secrets it needs. */
export const relayOn = (env: Env): boolean => (env.RELAY ?? 'on') === 'on' && keyed(env)
export const signInReady = (env: Env): boolean => keyed(env) && !!env.GITHUB_CLIENT_ID && !!env.GITHUB_CLIENT_SECRET
export const signUpOn = (env: Env): boolean => (env.SIGN_UP ?? 'on') === 'on' && signInReady(env)

export const accountOf = (env: Env, id: string) => env.ACCOUNTS.get(env.ACCOUNTS.idFromName(id))
/** A room belongs to one account's machine: another account can claim the same machine id and never meets this room. */
export const roomOf = (env: Env, account: string, host: string) => env.ROOMS.get(env.ROOMS.idFromName(`${account}/${host}`))
export const loginOf = (env: Env, id: string) => env.LOGINS.get(env.LOGINS.idFromName(id))
/** The same object by the id it knows itself by. */
export const loginAt = (env: Env, id: string) => env.LOGINS.get(env.LOGINS.idFromString(id))
export const meterOf = (env: Env) => env.METER.get(env.METER.idFromName('service'))
