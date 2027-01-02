import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { WebSocket } from 'ws'
import { startGithub } from '../local/github.mjs'
import { start } from '../local/workerd.mjs'

/** With this set every object is put to sleep by workerd before each request and each message, so each one wakes a new one. */
const ASLEEP = !!process.env.KYBERN_TEST_ASLEEP
/** Far ahead, so that alarms (which run on the real clock) never ring by themselves. */
export const NOON = Date.UTC(2031, 0, 6, 12)
export const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE

const bytes = (...parts) => Buffer.concat(parts.map(part => Buffer.from(part)))

export class Service {
  static async start(t, vars = {}) {
    const github = await startGithub()
    const served = await start({
      entry: 'test/lab.js',
      vars: { GITHUB_BASE_URL: github.url, GITHUB_CLIENT_ID: 'client', GITHUB_CLIENT_SECRET: 'secret', TICKET_KEY: 'k'.repeat(40), ...vars },
    })
    const service = Object.assign(new Service(), { github, url: served.url, store: served.store, now: NOON, sockets: [] })
    t.after(async () => {
      for (const socket of service.sockets) socket.raw.terminate()
      await served.stop()
      await github.stop()
    })
    await service.lab('set', { now: NOON })
    return service
  }

  async lab(what, body = {}) {
    const response = await fetch(`${this.url}/lab/${what}`, { method: 'POST', body: JSON.stringify(body) })
    if (!response.ok) throw new Error(`lab/${what}: ${await response.text()}`)
    return response.json()
  }
  set = values => this.lab('set', values)
  counts = (reset = false) => this.lab('counts', { reset })
  who = (space, name) => this.lab('who', { space, name })
  ring = (space, name) => this.lab('ring', { space, name })
  async at(now) {
    this.now = now
    await this.set({ now })
  }
  wait = ms => this.at(this.now + ms)
  async sleep() {
    if (ASLEEP && !this.holding) await this.lab('evict')
  }
  /** Runs `during` while the answer to one connection is held back, and lets go. The room can't sleep in between. */
  async whileHeld(connect, during) {
    await this.set({ hold: 1, held: 0 })
    await this.sleep()
    this.holding = true
    const connecting = connect()
    while (!(await this.set({})).held);
    await during()
    await this.set({ releases: this.releases = (this.releases ?? 0) + 1 })
    this.holding = false
    return connecting
  }
  /** How many rows all objects of one class have stored. Call it after `lab/evict`, when nothing is open. */
  storedRows(name) {
    const files = readdirSync(join(this.store, name)).filter(file => file.endsWith('.sqlite') && !file.startsWith('metadata'))
    return files.reduce((sum, file) => {
      const database = new DatabaseSync(join(this.store, name, file), { readOnly: true })
      const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      const rows = tables.reduce((total, table) => total + database.prepare(`SELECT count(*) AS n FROM "${table.name}"`).get().n, 0)
      database.close()
      return sum + rows
    }, 0)
  }
  /** Every byte the service stored, as text that can be searched. */
  stored() {
    const files = readdirSync(this.store, { recursive: true }).map(name => join(this.store, name)).filter(name => statSync(name).isFile())
    return files.map(name => readFileSync(name, 'latin1')).join('\n')
  }

  async request(method, path, { body, headers = {}, raw = false } = {}) {
    await this.sleep()
    const response = await fetch(path.startsWith('http') ? path : this.url + path, {
      method, headers, redirect: 'manual', body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    })
    if (raw) return response
    const json = await response.json()
    return { status: response.status, body: json, code: json.error?.code }
  }

  async connect(path, protocols, headers) {
    await this.sleep()
    return new Promise((resolve, reject) => {
      const raw = new WebSocket(this.url.replace('http', 'ws') + path, protocols, { headers, perMessageDeflate: false })
      const socket = new Socket(this, raw)
      this.sockets.push(socket)
      raw.once('open', () => resolve(socket))
      raw.once('unexpected-response', async (_, response) => {
        let text = ''
        for await (const chunk of response) text += chunk
        reject(Object.assign(new Error(`refused ${response.statusCode} ${text}`), { status: response.statusCode, code: JSON.parse(text).error.code }))
      })
      raw.on('error', reject)
    })
  }

  machine = (name = 'mac-mini', id) => new Member(this, 'machine', name, id)
  device = (name = 'Pixel 9', id) => new Member(this, 'device', name, id)
}

class Socket {
  constructor(service, raw) {
    this.service = service
    this.raw = raw
    this.inbox = []
    this.waiting = []
    // The service's close frame, which is when a client knows. workerd drops the connection itself up to ten seconds later
    // when the frame was sent from another socket's event, and `ws` reports only that.
    this.closed = new Promise(resolve => {
      raw.once('close', resolve)
      raw.once('open', () => raw._receiver.once('conclude', resolve))
    })
    raw.on('message', (data, binary) => {
      const message = binary ? Buffer.from(data) : data.toString().startsWith('{') ? JSON.parse(data.toString()) : data.toString()
      const next = this.waiting.shift()
      if (next) next(message)
      else this.inbox.push(message)
    })
  }
  next = () => this.inbox.length ? Promise.resolve(this.inbox.shift()) : new Promise(resolve => this.waiting.push(resolve))
  async send(message) {
    await this.service.sleep()
    this.raw.send(typeof message === 'object' && !Buffer.isBuffer(message) ? JSON.stringify(message) : message)
  }
  ping = () => new Promise(resolve => {
    this.raw.once('pong', resolve)
    this.raw.ping()
  })
  async close(code = 1000) {
    await this.service.sleep()
    this.raw.close(code)
    return this.closed
  }
}

/** A machine or a device, with the keys it would have. */
export class Member {
  constructor(service, kind, name, id = randomUUID()) {
    Object.assign(this, { service, kind, name, id })
    this.signing = generateKeyPairSync('ed25519')
    this.connectKey = randomBytes(32)
  }
  get signingKey() {
    return Buffer.from(this.signing.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64')
  }
  sign = (...parts) => sign(null, bytes(...parts), this.signing.privateKey)
  join(changes = {}) {
    return {
      kind: this.kind, id: this.id, name: this.name, os: this.kind === 'machine' ? 'macos' : 'android',
      signing_key: this.signingKey, connect_key: this.connectKey.toString('base64'),
      proof: this.sign(`kybern-connect-join-v1\0${this.kind}\0${this.id}\0`, this.connectKey).toString('base64'),
      ...this.kind === 'machine' && { cert: this.sign(`kybern-connect-key-v1\0${this.id}\0`, this.connectKey).toString('base64') },
      ...changes,
    }
  }

  /** `way` is the one of the app on the same device unless it says `link`. */
  async startLogin(way = this.kind === 'machine' ? 'desktop' : 'phone', changes) {
    const body = { name: this.name, way, ...way === 'desktop' && { port: PORT }, ...changes }
    return (await this.service.request('POST', '/v1/logins', { body })).body
  }
  waitLogin = ({ login_id, secret }) => this.service.connect(`/v1/logins/${login_id}/wait`, [], { authorization: `Bearer ${secret}` })
  async finish({ login_id, secret }, code, changes) {
    const answer = await this.service.request('POST', `/v1/logins/${login_id}/finish`, {
      body: { code, join: this.join(changes) }, headers: { authorization: `Bearer ${secret}` },
    })
    if (answer.status === 200) this.account = answer.body.account.id
    return answer
  }
  cancel = ({ login_id, secret }) => this.service.request('DELETE', `/v1/logins/${login_id}`, { headers: { authorization: `Bearer ${secret}` } })

  /** The whole way a person takes with the app on the same device. */
  async signIn(user) {
    const login = await this.startLogin()
    const { back } = await new Browser(this.service).approve(login.url, user)
    return this.finish(login, back.searchParams.get('code'))
  }
  /** By link as far as GitHub: the code went to whoever started it, and nothing else happened. */
  async byLink(user) {
    const login = await this.startLogin('link')
    const socket = await this.waitLogin(login)
    const page = await new Browser(this.service).approve(login.url, user)
    const said = await socket.next()
    return { login, socket, page, said, finish: changes => this.finish(login, said.code, changes) }
  }
  /** By link, and the person said yes at once. */
  signInByLink = async user => (await this.byLink(user)).finish()
  async redeem(invite, changes) {
    const answer = await this.service.request('POST', '/v1/invites/redeem', { body: { invite, join: this.join(changes) } })
    if (answer.status === 200) this.account = answer.body.account.id
    return answer
  }
  invite = async (kind = 'device') => (await this.call('POST', '/v1/invites', { for: kind })).body.invite

  authorization(method, path, text = '', { at = this.service.now, account = this.account, id = this.id, origin = this.service.url } = {}) {
    const seconds = Math.floor(at / 1000)
    const hash = createHash('sha256').update(text).digest('hex')
    const signature = this.sign(`kybern-connect-api-v1\0${origin}\n${method}\n${path}\n${seconds}\n${hash}`).toString('base64url')
    return `Kybern1 ${account}.${id}.${seconds}.${signature}`
  }
  call(method, path, body, options) {
    const text = body === undefined ? undefined : JSON.stringify(body)
    return this.service.request(method, path, { body: text, headers: { authorization: this.authorization(method, path, text, options) } })
  }
  directory = async () => (await this.call('GET', '/v1/directory')).body

  ticket = async to => (await this.call('POST', '/v1/tickets', to ? { host: to.id } : { link: true })).body
  enter = ({ ticket }) => this.service.connect('/v1/relay', ['kybern.connect.v1', `ticket.${ticket}`])
  /** Opens this machine's link, past the directory it is sent first. */
  async link() {
    const socket = await this.enter(await this.ticket())
    const first = await socket.next()
    if (first.t !== 'directory') throw new Error(`The first message on a link was ${JSON.stringify(first)}`)
    return Object.assign(socket, { directory: first.directory })
  }
  dial = async host => this.enter(await this.ticket(host))
  room = () => `${this.account}/${this.id}`
}

/** Where the app of a computer would listen. Nothing does here. */
export const PORT = 49_152

/**
 * As much of a browser as the sign-in needs: cookies, redirects, and the Origin it adds to a button's request. Where a
 * sign-in leaves for the app it stops, and `back` is the address the app gets.
 */
export class Browser {
  cookies = new Map()
  constructor(service) {
    this.service = service
  }
  async go(method, url, headers = {}) {
    const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ')
    const response = await this.service.request(method, url, { raw: true, headers: { ...cookie && { cookie }, ...headers } })
    for (const set of response.headers.getSetCookie()) {
      const [, name, value] = set.match(/^([^=]+)=([^;]*)/)
      this.cookies.set(name, value)
    }
    const location = response.headers.get('location')
    const to = location && new URL(location, url)
    if (to && /^(\/c|\/connect)\/back$/.test(to.pathname)) return { back: to }
    if (to) return this.go('GET', to.href)
    return { status: response.status, headers: response.headers, url, html: await response.text() }
  }
  /** The app's own page, which leads on to one of the service. */
  visit = url => this.go('GET', url)
  async open(url) {
    this.page = await this.go('GET', url)
    return this.page
  }
  async approve(url, user = this.service.github.user) {
    this.service.github.user = user
    await this.open(url)
    return this.press()
  }
  press(headers = { origin: this.service.url, 'sec-fetch-site': 'same-origin' }) {
    const action = this.page.html.match(/<form method="post" action="([^"]+)"/)?.[1]
    if (!action) throw new Error(`No button on this page: ${this.page.html}`)
    return this.go('POST', this.service.url + action, headers)
  }
}
export const heading = page => page.html.match(/<h1>(.*?)<\/h1>/s)[1].replace(/<\/?bdi>/g, '').replaceAll('&#39;', "'")

/** The host's side of a relay message. */
export const framed = (ch, text) => {
  const head = Buffer.alloc(4)
  head.writeUInt32BE(ch)
  return Buffer.concat([head, Buffer.from(text)])
}
