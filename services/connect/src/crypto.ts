import { clock } from './clock.ts'
import { cleanName, isId, type Join, type Kind, type Way } from './wire.ts'

const utf8 = new TextEncoder()

export const bytes = (...parts: (string | Uint8Array)[]): Uint8Array<ArrayBuffer> => {
  const all = parts.map(part => typeof part === 'string' ? utf8.encode(part) : part)
  const out = new Uint8Array(all.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of all) {
    out.set(part, at)
    at += part.length
  }
  return out
}

const base64 = (data: Uint8Array): string => btoa(String.fromCharCode(...data))
export const base64url = (data: Uint8Array): string =>
  base64(data).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')

/** Standard or URL-safe base64, or nothing. */
export function decode(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(text)) return undefined
  try {
    return Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0))
  } catch {
    return undefined
  }
}

export const random = (length: number): Uint8Array<ArrayBuffer> => crypto.getRandomValues(new Uint8Array(length))

/** What two people compare across a room. Every number is as likely as the others. */
export function fourDigits(): string {
  for (;;) {
    const [high = 0, low = 0] = random(2)
    const number = high << 8 | low
    if (number < 60_000) return String(number % 10_000).padStart(4, '0')
  }
}

const sha256 = async (data: Uint8Array<ArrayBuffer>): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', data))
export const sha256url = async (text: string): Promise<string> => base64url(await sha256(bytes(text)))

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && crypto.subtle.timingSafeEqual(a, b)

// --- Ed25519

export async function verify(key: string, signature: Uint8Array<ArrayBuffer>, message: Uint8Array<ArrayBuffer>): Promise<boolean> {
  const raw = decode(key)
  if (raw?.length !== 32 || signature.length !== 64) return false
  try {
    const imported = await crypto.subtle.importKey('raw', raw, 'Ed25519', false, ['verify'])
    return await crypto.subtle.verify('Ed25519', imported, signature, message)
  } catch {
    return false
  }
}

/** What an API signature covers, without the body itself. The origin makes it worthless at another service. */
export const signedText = async (request: Request, seconds: string, body: Uint8Array<ArrayBuffer>): Promise<string> => {
  const { origin, pathname, search } = new URL(request.url)
  const hash = [...await sha256(body)].map(byte => byte.toString(16).padStart(2, '0')).join('')
  return `kybern-connect-api-v1\0${origin}\n${request.method}\n${pathname}${search}\n${seconds}\n${hash}`
}

/** A join somebody sent, checked completely: shapes, the key's proof, and a machine's certificate. */
export async function readJoin(value: unknown): Promise<Join | undefined> {
  if (typeof value !== 'object' || value === null) return undefined
  const from = value as Record<string, unknown>
  const { kind, id, cert, proof } = from
  if ((kind !== 'machine' && kind !== 'device') || !isId(id) || typeof proof !== 'string') return undefined
  const name = cleanName(from.name)
  const os = cleanName(from.os, 40)
  const signing = typeof from.signing_key === 'string' ? decode(from.signing_key) : undefined
  const connect = typeof from.connect_key === 'string' ? decode(from.connect_key) : undefined
  const proven = decode(proof)
  if (!name || os === undefined || signing?.length !== 32 || connect?.length !== 32 || !proven) return undefined
  const join: Join = { kind, id, name, os, signing_key: base64(signing), connect_key: base64(connect) }
  if (!await verify(join.signing_key, proven, bytes(`kybern-connect-join-v1\0${kind}\0${id}\0`, connect))) return undefined
  if (kind === 'device') return join
  const certified = typeof cert === 'string' ? decode(cert) : undefined
  if (!certified || !await verify(join.signing_key, certified, bytes(`kybern-connect-key-v1\0${id}\0`, connect))) return undefined
  return { ...join, cert: base64(certified) }
}

// --- Things the service signs for itself, so that it can refuse made-up ones without asking an object

let imported: { secret: string; key: Promise<CryptoKey> } | undefined
const hmac = async (secret: string, purpose: string, data: Uint8Array): Promise<Uint8Array> => {
  if (imported?.secret !== secret) {
    imported = { secret, key: crypto.subtle.importKey('raw', bytes(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']) }
  }
  return new Uint8Array(await crypto.subtle.sign('HMAC', await imported.key, bytes(`kybern-connect-${purpose}-v1\0`, data)))
}

/** `<payload b64url>.<HMAC b64url>`; the payload carries its expiry as `e`, in milliseconds. */
export async function seal<T extends { e: number }>(secret: string, purpose: string, payload: T): Promise<string> {
  const text = base64url(bytes(JSON.stringify(payload)))
  return `${text}.${base64url(await hmac(secret, purpose, bytes(text)))}`
}

export async function unseal<T extends { e: number }>(secret: string, purpose: string, token: string): Promise<T | 'expired' | undefined> {
  const [text, mac, ...rest] = token.split('.')
  if (!text || !mac || rest.length || !sameBytes(bytes(mac), bytes(base64url(await hmac(secret, purpose, bytes(text)))))) return undefined
  const payload = JSON.parse(new TextDecoder().decode(decode(text))) as T
  return payload.e > clock.now() ? payload : 'expired'
}

const MAC = 16
/** A sign-in's id holds a name of 80 characters, of up to four bytes each. */
const LONGEST_ID = 600
/** The same for the ids people see in links and codes: short, and always 12 random bytes and an expiry at the end. */
async function mint(secret: string, purpose: string, head: Uint8Array, expires: number): Promise<{ token: string; nonce: string }> {
  const nonce = random(12)
  const body = new Uint8Array([...head, ...nonce, 0, 0, 0, 0])
  new DataView(body.buffer).setUint32(body.length - 4, Math.ceil(expires / 1000))
  return { token: base64url(bytes(body, (await hmac(secret, purpose, body)).subarray(0, MAC))), nonce: base64url(nonce) }
}

async function readMinted(secret: string, purpose: string, token: string) {
  const data = token.length <= LONGEST_ID ? decode(token) : undefined
  const headLength = (data?.length ?? 0) - 16 - MAC
  // Base64 has several spellings of the same bytes. Only the one that was handed out names the object.
  if (!data || headLength < 0 || base64url(data) !== token) return undefined
  const body = data.slice(0, -MAC)
  if (!sameBytes(data.slice(-MAC), (await hmac(secret, purpose, body)).slice(0, MAC))) return undefined
  return {
    head: body.subarray(0, headLength),
    nonce: base64url(body.subarray(headLength, headLength + 12)),
    expires: new DataView(body.buffer).getUint32(body.length - 4) * 1000,
  }
}

/** A sign-in is its id: all the service knows of it until GitHub answered, so that starting one stores nothing. */
export type SignIn = { way: Way; kind: Kind; name: string; /** Of `desktop`. */ port: number; nonce: string; expires: number }

const WAYS: Way[] = ['phone', 'desktop', 'link']
export async function mintLogin(secret: string, { way, name, port, expires }: Pick<SignIn, 'way' | 'name' | 'port' | 'expires'>): Promise<string> {
  const head = bytes(new Uint8Array([WAYS.indexOf(way), port >> 8, port & 255]), name)
  return (await mint(secret, 'login', head, expires)).token
}
export async function readLogin(secret: string, id: string): Promise<SignIn | undefined> {
  const read = await readMinted(secret, 'login', id)
  const way = WAYS[read?.head[0] ?? -1]
  if (!read || !way) return undefined
  const { head, nonce, expires } = read
  return {
    way, kind: way === 'phone' ? 'device' : 'machine', port: head[1]! << 8 | head[2]!, name: new TextDecoder().decode(head.subarray(3)), nonce, expires,
  }
}
/** Shown by the page and by whoever started the sign-in: forty bits, without letters that look alike. */
export async function loginCode(secret: string, id: string): Promise<string> {
  const letters = [...(await hmac(secret, 'login-code', bytes(id))).subarray(0, 8)].map(byte => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[byte % 32])
  return `${letters.slice(0, 4).join('')}-${letters.slice(4).join('')}`
}
/** Whoever started a sign-in holds this. It is computed from the id, so nothing has to be looked up to check it. */
export const loginSecret = async (secret: string, id: string): Promise<string> => base64url(await hmac(secret, 'login-secret', bytes(id)))
export const isLoginSecret = async (secret: string, id: string, given: string): Promise<boolean> =>
  sameBytes(bytes(given), bytes(await loginSecret(secret, id)))

export function mintInvite(secret: string, account: string, kind: Kind, expires: number) {
  const head = new Uint8Array(9)
  new DataView(head.buffer).setBigUint64(0, BigInt(account))
  head[8] = kind === 'machine' ? 1 : 2
  return mint(secret, 'invite', head, expires)
}

export async function readInvite(secret: string, invite: string) {
  const read = await readMinted(secret, 'invite', invite)
  if (read?.head.length !== 9) return undefined
  const account = String(new DataView(read.head.slice().buffer).getBigUint64(0))
  return { account, kind: (read.head[8] === 1 ? 'machine' : 'device') as Kind, nonce: read.nonce, expires: read.expires }
}
