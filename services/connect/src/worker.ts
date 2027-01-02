import { WAITING_FOR, type Done, type Op, type Ticket } from './account.ts'
import { clock, iso } from './clock.ts'
import {
  base64url, decode, isLoginSecret, loginCode, loginSecret, mintInvite, mintLogin, random, readInvite, readJoin, readLogin, seal,
  sha256url, signedText, type SignIn, unseal,
} from './crypto.ts'
import { accountOf, type Env, limits, loginOf, relayOn, roomOf, signInReady, signUpOn } from './env.ts'
import { authorizeUrl, githubOrigin, whoIs } from './github.ts'
import { answerPage, appPage, backPage, cancelledPage, confirmPage, donePage, finishedPage, githubPage, privacyPage, problemPage } from './pages.ts'
import { answer, cleanName, close, isCode, isId, Refusal, refuse } from './wire.ts'

export { Account } from './account.ts'
export { Login } from './login.ts'
export { Meter } from './meter.ts'
export { Room } from './room.ts'

const SIGN_IN_FOR = 10 * 60_000
const INVITE_FOR = 5 * 60_000
const TICKET_FOR = 60_000
/** Where the browser leaves for the app, on the service for a phone and on loopback for a computer. */
const PHONE_BACK = '/c/back'
const DESKTOP_BACK = '/connect/back'
const SKEW = 60_000
const LONGEST_BODY = 8_192
const PROTOCOL = 'kybern.connect.v1'
const COOKIE = '__Host-kybern-sign-in'
/** Lets Android open `/c` and `/c/back` in the app at once: the app and the certificate its releases are signed with. */
const ANDROID_APP = [{
  relation: ['delegate_permission/common.handle_all_urls'],
  target: {
    namespace: 'android_app', package_name: 'dev.kybern.mobile',
    sha256_cert_fingerprints: ['D9:5E:D1:BB:43:7B:04:DD:93:AD:28:0D:F0:C6:8A:A9:DA:91:36:39:0B:88:6F:85:CD:E8:FF:A9:2B:41:FE:08'],
  },
}]

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url)
    const agent = request.headers.get('user-agent') ?? ''
    if (request.method === 'GET' && pathname === '/c') return appPage(/iPhone|iPad|iPod/.test(agent))
    if (request.method === 'GET' && pathname === PHONE_BACK) return phoneBack(new URL(request.url), env, /Android/.test(agent))
    if (request.method === 'GET' && pathname === '/privacy') return privacyPage()
    if (request.method === 'GET' && pathname === '/.well-known/assetlinks.json') return Response.json(ANDROID_APP)
    const pages = pathname.startsWith('/login/')
    try {
      return await (pages ? browser(request, env) : api(request, env))
    } catch (error) {
      const refusal = error instanceof Refusal ? error : new Refusal(outOfDay(error) ? 'service_limit' : 'unavailable')
      return pages ? problemPage(refusal.code, env) : refuse(refusal.code, refusal.status)
    }
  },
} satisfies ExportedHandler<Env>

/** Cloudflare stops a free account's objects for the rest of the day with an error, not with a bill. */
const outOfDay = (error: unknown) => /free tier|daily limit/i.test(String(error))

// --- The API

async function api(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  const call = `${request.method} ${url.pathname}`
  if (call === 'GET /v1/meta') return meta(env)
  // A ticket is checked without any object, so the socket needs no other limit.
  if (call === 'GET /v1/relay') return relay(request, env)
  await limit(env.RATE_ADDRESS, address(request))

  if (call === 'POST /v1/logins') return startLogin(request, env, url.origin)
  const [, login, what] = url.pathname.match(/^\/v1\/logins\/([\w-]+)(\/wait|\/finish)?$/) ?? []
  if (login) return startersCall(`${request.method} ${what ?? ''}`, request, env, login)
  if (call === 'POST /v1/invites/redeem') return redeem(request, env)
  return signed(request, env, url)
}

function meta(env: Env): Response {
  const { machines, devices, accountMessages, messageBytes, peers } = limits(env)
  return answer({
    version: 1, relay: relayOn(env), sign_up: signUpOn(env),
    limits: { machines, devices, messages_per_day: accountMessages, message_bytes: messageBytes, peers },
  })
}

async function startLogin(request: Request, env: Env, origin: string): Promise<Response> {
  if (!signInReady(env)) throw new Refusal('sign_up_off')
  await limit(env.RATE_SIGN_IN, address(request))
  const { name: given, way, port = 0 } = await json(request)
  const name = cleanName(given)
  if (!name || (way !== 'phone' && way !== 'desktop' && way !== 'link')) throw new Refusal('bad_request')
  // The address to return to is made here from the port alone.
  if (way === 'desktop' ? !Number.isInteger(port) || (port as number) < 1024 || (port as number) > 65_535 : port !== 0) throw new Refusal('bad_request')
  const expires = clock.now() + SIGN_IN_FOR
  const id = await mintLogin(env.TICKET_KEY!, { way, name, port: port as number, expires })
  return answer({
    login_id: id, secret: await loginSecret(env.TICKET_KEY!, id), url: `${origin}/login/${id}`, code: await loginCode(env.TICKET_KEY!, id),
    expires_at: iso(expires),
  })
}

/** Made when GitHub answered: who signed in, for the sign-in `l`. Worth nothing without that one's secret. */
type Code = { l: string; a: string; n: string; at: number; e: number }

/** What whoever started a sign-in may ask of it. */
async function startersCall(call: string, request: Request, env: Env, id: string): Promise<Response> {
  const secret = request.headers.get('authorization')?.match(/^Bearer ([\w-]+)$/)?.[1] ?? protocol(request, 'secret')
  if (!env.TICKET_KEY || !secret || !await isLoginSecret(env.TICKET_KEY, id, secret)) throw new Refusal('unauthorized')
  const login = await readLogin(env.TICKET_KEY, id)
  const link = login?.way === 'link'
  if (!login || lastsUntil(login) <= clock.now()) throw new Refusal('expired')
  switch (call) {
    case 'GET /wait':
      if (!link) throw new Refusal('bad_request')
      needSocket(request)
      return agreed(request, await loginOf(env, id).fetch(request))
    case 'DELETE ':
      if (link) await loginOf(env, id).cancel()
      return answer({})
    case 'POST /finish': {
      const body = await json(request)
      const code = typeof body.code === 'string' ? await unseal<Code>(env.TICKET_KEY, 'code', body.code) : undefined
      if (code === 'expired') throw new Refusal('expired')
      const join = await readJoin(body.join)
      // What joins is what the page showed.
      if (code?.l !== login.nonce || join?.kind !== login.kind || join.name !== login.name) throw new Refusal('bad_request')
      const by = {
        nonce: login.nonce, login: loginOf(env, id).id.toString(), link, at: code.at, until: code.e, fresh: login.expires > clock.now(),
      }
      const finished = ok(await accountOf(env, code.a).finish({ id: code.a, login: code.n }, by, join, signUpOn(env)))
      return answer(finished, 'waiting' in finished ? 202 : 200)
    }
  }
  throw new Refusal('not_found')
}

async function redeem(request: Request, env: Env): Promise<Response> {
  await limit(env.RATE_SIGN_IN, address(request))
  const body = await json(request)
  const invite = env.TICKET_KEY && typeof body.invite === 'string' ? await readInvite(env.TICKET_KEY, body.invite) : undefined
  if (!invite) throw new Refusal(env.TICKET_KEY ? 'bad_request' : 'relay_off')
  if (invite.expires <= clock.now()) throw new Refusal('expired')
  const join = await readJoin(body.join)
  if (!join || join.kind !== invite.kind) throw new Refusal('bad_request')
  return answer(ok(await accountOf(env, invite.account).redeem(invite.nonce, join)))
}

async function signed(request: Request, env: Env, url: URL): Promise<Response> {
  const given = request.headers.get('authorization')?.match(/^Kybern1 ([1-9]\d{0,15})\.(.{1,80})\.(\d{1,12})\.([\w-]{86})$/)
  const caller = given?.[2]
  const signature = given && decode(given[4]!)
  if (!given || !isId(caller) || !signature) throw new Refusal('unauthorized')
  const [, account = '', , seconds = ''] = given
  if (Math.abs(clock.now() - Number(seconds) * 1000) > SKEW) throw new Refusal('expired', 401)
  const body = await read(request)
  const { op, reply } = await operation(`${request.method} ${url.pathname}`, body, env, { account, caller, origin: url.origin })
  await limit(env.RATE_CALLER, `${account}.${caller}`)
  const text = await signedText(request, seconds, body)
  const done: Done = ok(await accountOf(env, account).call({ id: caller, text, signature }, op))
  return answer(reply ? await reply(done) : {})
}

/** What a signed call asks for. Anything malformed ends here, before the account hears of it. */
async function operation(
  call: string, body: Uint8Array<ArrayBuffer>, env: Env, { account, caller, origin }: { account: string; caller: string; origin: string },
): Promise<{ op: Op; reply?: (done: Done) => unknown }> {
  switch (call) {
    case 'GET /v1/directory':
      return { op: { do: 'directory' }, reply: ({ directory }) => directory }
    case 'DELETE /v1/account':
      return { op: { do: 'delete_account' } }
    case 'PATCH /v1/self': {
      const name = cleanName(parse(body).name)
      if (!name) throw new Refusal('bad_request')
      return { op: { do: 'rename', name } }
    }
    case 'POST /v1/invites': {
      const kind = parse(body).for
      if (kind !== 'machine' && kind !== 'device') throw new Refusal('bad_request')
      if (!env.TICKET_KEY) throw new Refusal('relay_off')
      const until = clock.now() + INVITE_FOR
      const { token, nonce } = await mintInvite(env.TICKET_KEY, account, kind, until)
      return { op: { do: 'invite', nonce, kind, until }, reply: () => ({ invite: token, expires_at: iso(until) }) }
    }
    case 'POST /v1/tickets': {
      const { host, link } = parse(body)
      if (link === true ? host !== undefined : !isId(host)) throw new Refusal('bad_request')
      if (!relayOn(env)) throw new Refusal('relay_off')
      return {
        op: { do: 'ticket', ...link !== true && { host: host as string } },
        reply: async ({ caller: { kind, key }, directory }) => {
          const ticket: Ticket = {
            a: account, h: link === true ? caller : host as string, r: link === true ? 'link' : 'peer',
            k: kind, i: caller, s: key, n: base64url(random(12)), e: clock.now() + TICKET_FOR,
          }
          return { url: `${origin.replace(/^http/, 'ws')}/v1/relay`, ticket: await seal(env.TICKET_KEY!, 'ticket', ticket), directory }
        },
      }
    }
  }
  const [, method, list, id, confirm] = call.match(/^(DELETE|POST) \/v1\/(machines|devices|waiting)\/([^/]+)(\/confirm)?$/) ?? []
  if (!id || (list === 'waiting' ? method !== 'POST' || confirm : (method === 'POST') !== !!confirm)) throw new Refusal('not_found')
  const member = part(id)
  if (!isId(member)) throw new Refusal('bad_request')
  if (list === 'waiting') {
    const { allow, code } = parse(body)
    if (typeof allow !== 'boolean' || typeof code !== 'string') throw new Refusal('bad_request')
    return { op: { do: 'decide', id: member, allow, code } }
  }
  return { op: { do: confirm ? 'confirm' : 'remove', kind: list === 'machines' ? 'machine' : 'device', id: member } }
}

// --- The relay

async function relay(request: Request, env: Env): Promise<Response> {
  needSocket(request)
  const token = protocol(request, 'ticket')
  if (!relayOn(env)) return agreed(request, relayOff())
  const ticket = token ? await unseal<Ticket>(env.TICKET_KEY!, 'ticket', token) : undefined
  if (!ticket) throw new Refusal('unauthorized')
  if (ticket === 'expired') throw new Refusal('expired', 401)
  // The room finds out that a ticket was used before, but asking it costs. A loop has to end here.
  await limit(env.RATE_CALLER, `${ticket.a}.${ticket.i} relay`)
  // A fresh request: nothing else the caller sent reaches the room.
  const headers = { upgrade: 'websocket', 'x-kybern-ticket': JSON.stringify(ticket) }
  return agreed(request, await roomOf(env, ticket.a, ticket.h).fetch('https://room/', { headers }))
}

/** A phone can't read the status of a refused socket, so it gets one that closes with the reason. No object is asked. */
function relayOff(): Response {
  const { 0: client, 1: socket } = new WebSocketPair()
  socket.accept()
  socket.close(close.relayOff)
  return new Response(null, { status: 101, webSocket: client })
}

// --- The browser

async function browser(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  const id = url.pathname.slice('/login/'.length)
  await limit(env.RATE_ADDRESS, address(request))
  if (!signInReady(env)) throw new Refusal('unavailable')
  if (request.method === 'GET' && id === 'callback') return returned(url, request, env)
  if (request.method === 'GET' && id === 'done') {
    const problem = url.searchParams.get('problem')
    return problem === null ? donePage() : problemPage(isCode(problem) ? problem : 'unavailable', env, 'machine')
  }
  if (!/^[\w-]+$/.test(id)) throw new Refusal('not_found')
  const login = await liveLogin(env, id)

  if (request.method === 'GET') {
    return confirmPage(id, login, await loginCode(env.TICKET_KEY!, id), [githubOrigin(env), ...login.way === 'desktop' ? [loopback(login)] : []])
  }
  if (request.method !== 'POST') throw new Refusal('not_found')

  // Only the button on our own page leads to GitHub. Another site must not press it for somebody who never saw the code.
  const from = request.headers.get('sec-fetch-site')
  if (request.headers.get('origin') !== url.origin || (from && from !== 'same-origin')) throw new Refusal('bad_request')
  await limit(env.RATE_SIGN_IN, address(request))
  const verifier = base64url(random(32))
  const challenge = await sha256url(verifier)
  const state = await seal(env.TICKET_KEY!, 'state', { l: id, c: challenge, e: clock.now() + SIGN_IN_FOR })
  return new Response(null, {
    status: 303,
    headers: {
      location: authorizeUrl(env, `${url.origin}/login/callback`, state, challenge),
      'set-cookie': `${COOKIE}=${verifier}; Path=/; Max-Age=${SIGN_IN_FOR / 1000}; HttpOnly; Secure; SameSite=Lax`,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    },
  })
}

/** Back from GitHub. The state names the sign-in, and the cookie proves that this browser pressed the button. */
async function returned(url: URL, request: Request, env: Env): Promise<Response> {
  const state = await unseal<{ l: string; c: string; e: number }>(env.TICKET_KEY!, 'state', url.searchParams.get('state') ?? '')
  if (state === 'expired') throw new Refusal('expired')
  const verifier = request.headers.get('cookie')?.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]{43})(?:;|$)`))?.[1]
  if (!state || !verifier || await sha256url(verifier) !== state.c) throw new Refusal('bad_request')
  const login = await liveLogin(env, state.l)
  if (url.searchParams.has('error')) return cancelledPage(state.l)
  const code = url.searchParams.get('code')
  const person = code && await whoIs(env, `${url.origin}/login/callback`, code, verifier)
  if (!person) return githubPage(state.l)

  // From here on GitHub is done, and nothing is added. The code goes to where the sign-in was started, and nowhere else.
  const now = clock.now()
  const made: Code = { l: login.nonce, a: person.id, n: person.login, at: now, e: lastsUntil(login) }
  const sealed = await seal(env.TICKET_KEY!, 'code', made)
  if (login.way === 'link') {
    return await loginOf(env, state.l).signedIn(person, sealed, made.e) ? answerPage(login.name) : finishedPage('machine')
  }
  const back = new URL(login.way === 'desktop' ? `${loopback(login)}${DESKTOP_BACK}` : `${url.origin}${PHONE_BACK}`)
  back.search = new URLSearchParams({ login: state.l, code: sealed }).toString()
  return new Response(null, { status: 303, headers: { location: back.href, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } })
}

// --- Small things

/** The page where the app didn't open by itself. Only what the service wrote into the address goes on to the app. */
function phoneBack({ origin, searchParams }: URL, env: Env, android: boolean): Promise<Response> {
  const login = searchParams.get('login') ?? '', code = searchParams.get('code') ?? ''
  if (!/^[\w-]+$/.test(login) || !/^[\w-]+\.[\w-]+$/.test(code)) return problemPage('bad_request', env)
  return backPage(`${origin}${PHONE_BACK}?login=${login}&code=${code}`, android)
}

const loopback = ({ port }: SignIn): string => `http://127.0.0.1:${port}`
/** By link, a computer of the account may have to allow it after the ten minutes for the browser. */
const lastsUntil = ({ way, expires }: SignIn): number => expires + (way === 'link' ? WAITING_FOR : 0)

const liveLogin = async (env: Env, id: string): Promise<SignIn> => {
  const login = await readLogin(env.TICKET_KEY!, id)
  if (!login || login.expires <= clock.now()) throw new Refusal('expired')
  return login
}

const ok = <T extends object>(result: T): Exclude<T, { error: unknown }> => {
  if ('error' in result) throw new Refusal(result.error as Refusal['code'])
  return result as Exclude<T, { error: unknown }>
}

const protocols = (request: Request) => (request.headers.get('sec-websocket-protocol') ?? '').split(',').map(text => text.trim())
const protocol = (request: Request, name: string): string | undefined =>
  protocols(request).find(text => text.startsWith(`${name}.`))?.slice(name.length + 1)
/** Names the subprotocol on an opened socket, when it was offered: clients refuse one they didn't ask for. */
const agreed = (request: Request, response: Response): Response => response.webSocket && protocols(request).includes(PROTOCOL)
  ? new Response(null, { status: 101, webSocket: response.webSocket, headers: { 'sec-websocket-protocol': PROTOCOL } })
  : response
function needSocket(request: Request): void {
  if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') throw new Refusal('bad_request')
}

async function read(request: Request): Promise<Uint8Array<ArrayBuffer>> {
  const body = new Uint8Array(LONGEST_BODY)
  let length = 0
  for await (const chunk of request.body ?? []) {
    if (length + chunk.length > LONGEST_BODY) throw new Refusal('bad_request')
    body.set(chunk, length)
    length += chunk.length
  }
  return body.slice(0, length)
}
function parse(body: Uint8Array): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(body))
    if (typeof value === 'object' && value) return value as Record<string, unknown>
  } catch {
    // Said below.
  }
  throw new Refusal('bad_request')
}
const json = async (request: Request) => parse(await read(request))
const part = (text: string): string => {
  try {
    return decodeURIComponent(text)
  } catch {
    return ''
  }
}

/** Handed to Cloudflare's limiter and nowhere else. A home gets a whole IPv6 network, so that is one caller. */
function address(request: Request): string {
  const ip = request.headers.get('cf-connecting-ip') ?? ''
  if (!ip.includes(':')) return ip
  const [head = '', tail = ''] = ip.split('::')
  const front = head.split(':').filter(Boolean)
  const back = tail.split(':').filter(Boolean)
  return [...front, ...Array<string>(Math.max(0, 8 - front.length - back.length)).fill('0'), ...back].slice(0, 4).join(':')
}

async function limit(limiter: RateLimit | undefined, key: string): Promise<void> {
  if (limiter && !(await limiter.limit({ key })).success) throw new Refusal('rate_limited')
}
