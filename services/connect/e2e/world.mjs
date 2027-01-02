// Everything between a phone and an agent, for real: `kybernd` processes, the service on workerd, and the phone's own
// client. Pretended are only GitHub, Tailscale and the agent. All of it lives in a folder of its own.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, watch, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { KybernClient } from '../../../packages/kybern-client/src/client.ts'
import { ConnectClient } from '../../../packages/kybern-client/src/connect/connect.ts'
import { fromBase64, toBase64 } from '../../../packages/kybern-client/src/connect/bytes.ts'
import { parseConnectLink } from '../../../packages/kybern-client/src/connect/link.ts'
import { MachineSet, randomNonce } from '../../../packages/kybern-client/src/machines.ts'
import { applyEvent, emptyThreadState, seedFromGet } from '../../../packages/kybern-client/src/transcript.ts'
import { nodeCrypto } from '../../../packages/kybern-client/tests/connect-crypto.mjs'
import { memoryCredentials, memoryStore } from '../../../packages/kybern-client/tests/machine-fakes.mjs'
import { startGithub } from '../local/github.mjs'
import { start } from '../local/workerd.mjs'
import { Browser } from '../test/service.mjs'
import { startTap } from './tap.mjs'

const root = fileURLToPath(new URL('../../..', import.meta.url))
const KYBERND = process.env.KYBERND ?? join(root, 'target/debug/kybernd')
const KYBERN = join(dirname(KYBERND), 'kybern')
const AGENT = fileURLToPath(new URL('agent.mjs', import.meta.url))
/** How long anything may take before the test says what it waited for. Nothing takes this long. */
const PATIENCE = Number(process.env.E2E_PATIENCE_MS ?? 30_000)

/** Daemons that run. None outlives this process, also when the test runner gives up on it. */
const running = new Set()
process.once('exit', () => running.forEach(child => child.kill('SIGKILL')))
process.once('SIGTERM', () => process.exit(1))

export class World {
  static async start(t, vars = {}) {
    if (!existsSync(KYBERND)) throw new Error(`No kybernd at ${KYBERND}. Build it with "cargo build -p kybern --bin kybernd", or name one in KYBERND.`)
    const world = new World()
    world.home = mkdtempSync(join(tmpdir(), 'kybern-e2e-'))
    world.closers = []
    t?.after(() => world.stop())
    chmodSync(AGENT, 0o755)
    world.github = await startGithub()
    world.served = await start({
      entry: 'test/lab.js',
      vars: { GITHUB_BASE_URL: world.github.url, GITHUB_CLIENT_ID: 'client', GITHUB_CLIENT_SECRET: 'secret', TICKET_KEY: 'k'.repeat(40), ...vars },
    })
    world.tap = await startTap(Number(new URL(world.served.url).port))
    world.url = world.tap.url
    return world
  }
  async stop() {
    for (const close of this.closers.splice(0).reverse()) await close()
    await this.tap?.stop()
    await this.served?.stop()
    await this.github?.stop()
    if (process.env.E2E_KEEP) console.log(`kept ${this.home}`)
    else rmSync(this.home, { recursive: true, force: true, maxRetries: 5 })
  }

  /** What the lab around the service does: set limits and the clock. Not through the tap, as no client can. */
  async lab(what, body = {}) {
    const response = await fetch(`${this.served.url}/lab/${what}`, { method: 'POST', body: JSON.stringify(body) })
    if (!response.ok) throw new Error(`lab/${what}: ${await response.text()}`)
    return response.json()
  }

  /**
   * A person with a browser: opens the page, and presses "Continue with GitHub". Where the browser then leaves for an app, a
   * computer's app on this device has its own port, and `back` is what the system gives to a phone's.
   */
  async approveInBrowser(url) {
    const page = await this.browser().approve(url, this.github.user)
    return page.back?.pathname === '/connect/back' ? this.visit(page.back.href) : page
  }
  /** As far as the address the browser is about to open. */
  leaveGithub = async url => (await this.browser().approve(url, this.github.user)).back
  visit = url => this.browser().visit(url)
  browser = () => new Browser({ url: this.url, github: this.github, request: (method, at, { headers }) => fetch(at, { method, headers, redirect: 'manual' }) })

  daemon = (name, options) => Daemon.start(this, name, options)
  /** Every byte the service got and every byte it kept, as text to search. */
  known() {
    const files = readdirSync(this.served.store, { recursive: true }).map(name => join(this.served.store, name)).filter(name => statSync(name).isFile())
    return Buffer.concat([...this.tap.heard, ...files.map(name => readFileSync(name))]).toString('latin1')
  }
  /** Machines that see each other on a pretend tailnet. */
  async network(...names) {
    const block = await freeBlock(this)
    const nodes = names.map((name, index) => ({
      name, node_id: `n${name}`, ip: `100.64.${block}.${index + 1}`, listen: `127.${block}.0.${index + 2}`, login: 'owner@example.com', user_id: 1,
    }))
    return names.map(name => {
      const tailnet = join(this.home, `${name}-tailnet.json`)
      writeFileSync(tailnet, JSON.stringify({ self: name, tailnet: 'fake.ts.net', nodes }))
      return { name, tailnet }
    })
  }
  phone = options => Phone.create(this, options)
}

/** A `127.<block>.0.x` network nobody else on this computer uses: the lease the daemon's own process tests take. */
async function freeBlock(world) {
  const { createServer } = await import('node:net')
  for (let i = 0; i < 55; i++) {
    const block = 200 + (process.pid + i) % 55
    const lease = createServer()
    const held = await new Promise(resolve => lease.once('error', () => resolve(false)).listen(4169, `127.${block}.0.254`, () => resolve(true)))
    if (!held) continue
    world.closers.push(() => new Promise(resolve => lease.close(resolve)))
    return block
  }
  throw new Error('Every loopback block is taken')
}

/** Resolves once `read` gives something. `hear` registers a callback for whatever may change the answer. */
export function until(what, read, hear) {
  return new Promise((resolve, reject) => {
    let over = false
    let off = () => {}
    const finish = (settle, value) => {
      over = true
      clearTimeout(patience)
      queueMicrotask(() => off())
      settle(value)
    }
    const look = () => {
      if (over) return
      try {
        const value = read()
        if (value) finish(resolve, value)
      } catch (error) {
        finish(reject, error)
      }
    }
    const patience = setTimeout(() => finish(reject, new Error(`Gave up waiting for ${typeof what === 'function' ? what() : what}`)), PATIENCE)
    off = hear(look) ?? off
    look()
  })
}

/** What a file says, once there is something in it. */
const written = file => until(file, () => existsSync(file) && readFileSync(file, 'utf8').trim(), look => {
  const watcher = watch(join(file, '..'), look)
  return () => watcher.close()
})

/** What a daemon may see of this computer: no folder, token or daemon of whoever runs the tests. */
function cleanEnv(home) {
  const env = Object.fromEntries(['PATH', 'LANG', 'TMPDIR', 'LD_LIBRARY_PATH'].filter(name => process.env[name]).map(name => [name, process.env[name]]))
  return { ...env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'), XDG_CACHE_HOME: join(home, '.cache'), XDG_RUNTIME_DIR: join(home, 'run') }
}

// ---- a computer ----

export class Daemon {
  static async start(world, name, { tailnet, agentPace = 10 } = {}) {
    const daemon = Object.assign(new Daemon(), { world, name, tailnet, dir: join(world.home, name), home: join(world.home, `${name}-home`) })
    for (const folder of [daemon.dir, daemon.home, join(daemon.home, 'run')]) mkdirSync(folder, { recursive: true })
    writeFileSync(join(daemon.dir, 'settings.json'), JSON.stringify({
      network: { enabled: true },
      providers: {
        'claude-code': { binary: AGENT, env: { AGENT_PACE_MS: String(agentPace) } },
        // The agents of whoever runs the tests stay out: what they start outlives the daemon.
        ...Object.fromEntries(['codex', 'opencode', 'pi', 'omp', 'cursor', 'antigravity'].map(kind => [kind, { binary: join(world.home, 'not-installed') }])),
      },
    }))
    if (!tailnet) {
      daemon.tailnet = join(world.home, `${name}-tailnet.json`)
      writeFileSync(daemon.tailnet, JSON.stringify({ self: name, tailnet: 'fake.ts.net', nodes: [] }))
    }
    world.closers.push(() => daemon.stop())
    await daemon.run()
    return daemon
  }

  /** Starts the process, also again after `stop`. */
  async run() {
    rmSync(join(this.dir, 'daemon.port'), { force: true })
    const log = openSync(this.log = join(this.world.home, `${this.name}.log`), 'a')
    this.process = spawn(KYBERND, ['--data-dir', this.dir, '--port', String(this.port ?? 0), '--bind', '127.0.0.1'], {
      stdio: ['ignore', log, log],
      env: { ...cleanEnv(this.home), KYBERN_CONNECT_URL: this.world.url, KYBERN_TAILSCALE_FAKE: this.tailnet, RUST_LOG: process.env.E2E_LOG ?? 'info', NO_COLOR: '1' },
    })
    closeSync(log)
    const child = this.process
    running.add(child)
    this.exited = new Promise(resolve => child.once('exit', code => {
      running.delete(child)
      resolve(code)
    }))
    const port = await Promise.race([written(join(this.dir, 'daemon.port')), this.exited.then(code => { throw new Error(`kybernd exited (${code}):\n${readFileSync(this.log, 'utf8').slice(-4000)}`) })])
    this.port = Number(port)
    this.client = this.connect(await written(join(this.dir, 'daemon.token')))
    await until(`${this.name} to answer`, () => this.client.status === 'open', look => this.client.onStatus(look))
    this.id = this.client.info.machine_id
  }
  async stop() {
    this.client?.close()
    if (!this.process || this.process.exitCode !== null || this.process.signalCode) return
    this.process.kill()
    const hard = setTimeout(() => this.process.kill('SIGKILL'), 5_000)
    await this.exited
    clearTimeout(hard)
  }

  get url() {
    return `ws://127.0.0.1:${this.port}/ws`
  }
  /** A client on the daemon's own address, as the app on that computer is. */
  connect(token) {
    const client = new KybernClient({ url: this.url, token }, { createSocket: url => new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } }) })
    client.connect()
    return client
  }
  call = (method, params = {}) => this.client.call(method, params)

  /** Waits for a status of Connect here: the daemon says every change. */
  async connectStatus(what, holds) {
    let status = await this.call('connect.status')
    const off = new Set()
    return until(() => `${this.name}: ${what}. It says ${JSON.stringify(status)}`, () => holds(status) && status, look => {
      const end = this.client.onNotification('connect.changed', next => {
        status = next
        look()
      })
      off.add(end)
      return end
    })
  }
  online = () => this.connectStatus('online', ({ state }) => state === 'online')
  /** Signs in the way the app does, with someone at a browser. */
  async signIn() {
    const { url } = await this.call('connect.sign_in')
    await this.world.approveInBrowser(url)
    return this.online()
  }
  /** As `kybern connect` does: a link for a browser anywhere. */
  startByLink = () => this.call('connect.sign_in', { by_link: true })
  async signInByLink() {
    await this.world.approveInBrowser((await this.startByLink()).url)
    const { sign_in } = await this.connectStatus('who signed in', status => status.sign_in?.signed_in)
    await this.call('connect.sign_in.answer', { account_id: sign_in.signed_in.id, yes: true })
    return this.online()
  }
  /** Runs `kybern` on this computer, in a terminal of its own (`script` of util-linux) or without one. */
  cli(args, { terminal = false } = {}) {
    const command = [KYBERN, '--data-dir', this.dir, ...args]
    const [file, ...rest] = terminal ? ['script', '-qec', command.map(part => `'${part}'`).join(' '), '/dev/null'] : command
    const child = spawn(file, rest, { env: { ...cleanEnv(this.home), NO_COLOR: '1' }, stdio: ['pipe', 'pipe', 'pipe'] })
    running.add(child)
    if (!terminal) child.stdin.end()
    let said = ''
    const looks = new Set()
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', text => {
        said += text
        looks.forEach(look => look())
      })
    }
    const ended = new Promise(resolve => child.once('close', code => {
      running.delete(child)
      resolve({ code, said })
    }))
    this.world.closers.push(() => void child.kill())
    const says = what => until(() => `kybern ${args.join(' ')} to say ${what}. It says ${said}`, () => typeof what === 'string' ? said.includes(what) : said.match(what), look => {
      looks.add(look)
      return () => looks.delete(look)
    })
    return { ended, says, text: () => said, type: text => child.stdin.write(text), link: async () => (await says(/(http\S+\/login\/[\w-]+)\s/))[1] }
  }
  invite = async () => (await this.call('connect.invite')).url

  async project() {
    if (this.projectId) return this.projectId
    const folder = join(this.home, 'project')
    mkdirSync(folder, { recursive: true })
    const git = (...args) => execFileSync('git', ['-C', folder, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { env: cleanEnv(this.home) })
    git('init', '-q')
    writeFileSync(join(folder, 'README.md'), 'A project.\n')
    git('add', '.')
    git('commit', '-qm', 'start')
    this.projectId = (await this.call('projects.add', { path: folder })).id
    return this.projectId
  }
  /** A thread that is at work on `prompt`. */
  async thread(prompt, { title, permission_mode = 'full-access' } = {}) {
    const project_id = await this.project()
    const thread = await this.call('threads.create', {
      project_id, provider: { kind: 'claude-code', instance: 'default' }, pin_account: false, permission_mode, use_worktree: false,
      ...title && { title }, message: text(prompt),
    })
    return thread.id
  }
  /** Resolves when the thread's turn is over, which may have been before this was called. */
  async settled(thread_id) {
    let ended = false
    const sub = this.client.subscribeEvents({ thread_id }, event => { ended ||= event.kind === 'turn_completed' || event.kind === 'turn_failed' })
    try {
      let status
      const read = async () => { status = (await this.call('threads.get', { thread_id, transcript_limit: 1 })).thread.status }
      await read()
      await until(`${thread_id} to finish`, () => ended || status === 'idle' || status === 'failed', look => {
        const off = this.client.onNotification('event', () => queueMicrotask(look))
        return off
      })
    } finally {
      sub.unsubscribe()
    }
  }
}

export const text = value => ({ parts: [{ type: 'text', text: value }] })

// ---- a phone ----

export const connectSocket = (url, protocols, headers) => new WebSocket(url, { protocols, headers })
export const phoneSocket = (url, token, headers) => new WebSocket(url, { headers: { ...headers, origin: 'tauri://localhost', Authorization: `Bearer ${token}` } })

export class Phone {
  static create(world, { id = crypto.randomUUID(), name = 'Pixel 9', connect: options = {}, ...set } = {}) {
    const files = { keys: null, account: null }
    const connect = new ConnectClient({
      storage: {
        readKeys: async () => files.keys, writeKeys: async value => void (files.keys = value),
        readAccount: async () => files.account, writeAccount: async value => void (files.account = value),
      },
      crypto: nodeCrypto, device: { id: () => id, name, os: 'android' }, socket: connectSocket, ...options,
    })
    const credentials = memoryCredentials()
    const machines = new MachineSet({
      store: memoryStore(), credentials, deviceId: id, connect, socket: phoneSocket, operationId: () => crypto.randomUUID(),
      verifyProof: ({ signingKey, proof, message }) => nodeCrypto.verify(fromBase64(proof), message, fromBase64(signingKey)),
      transport: { nonce: () => randomNonce() },
      // How long a dropped way is given before another one is looked for.
      reconnectGraceMs: 300, ...set,
    })
    const phone = Object.assign(new Phone(), { world, id, name, files, connect, set: machines, credentials })
    world.closers.push(() => {
      machines.dispose()
      connect.dispose()
    })
    return phone
  }

  async signIn() {
    const signIn = await this.connect.signIn(this.world.url)
    const { back } = await this.world.approveInBrowser(signIn.url)
    assert.equal(await this.connect.returned(back.href), 'signed_in')
    await signIn.done
  }
  /** This phone's public keys as an account lists them. */
  keys() {
    const { signing, connect } = JSON.parse(this.files.keys)
    const key = (make, secret) => toBase64(make(fromBase64(secret)))
    return { signing_key: key(nodeCrypto.ed25519PublicKey, signing), connect_key: key(nodeCrypto.x25519PublicKey, connect) }
  }
  /** Waits for what the machine's row shows. */
  sees(machineId, what, holds) {
    return until(
      () => `the phone to see ${what}. It sees ${JSON.stringify((({ status, error, route }) => ({ status, error, route }))(this.set.connection(machineId) ?? {}))}`,
      () => holds(this.set.connection(machineId)) && this.set.connection(machineId),
      look => this.set.onChange(look),
    )
  }
  reaches = (machineId, kind) => this.sees(machineId, `${machineId} online${kind ? ` over ${kind}` : ''}`,
    machine => machine?.status === 'online' && machine.client.status === 'open' && (!kind || machine.route?.kind === kind))
  client = machineId => this.set.clientFor(machineId)
  /** Lets this phone in through the link in a computer's code. */
  redeem = url => this.connect.redeem(parseConnectLink(url))

  /** Hears a machine as the app does, from now on: `events` is all that arrived, in order. */
  follow(machineId) {
    this.heard ??= new Map()
    if (!this.heard.has(machineId)) {
      const heard = { events: [], listeners: new Set() }
      this.heard.set(machineId, heard)
      this.set.handleFor(machineId).subscribeEvents({}, event => {
        heard.events.push(event)
        for (const listener of [...heard.listeners]) listener(event)
      })
    }
    return this.heard.get(machineId)
  }
  /** Waits for an event of a machine, also one that came already. */
  hears = (machineId, what, which) => until(what, () => this.follow(machineId).events.find(which), look => {
    const { listeners } = this.follow(machineId)
    listeners.add(look)
    return () => listeners.delete(look)
  })

  /** Opens a thread on the screen: what was said so far, and then as it is written. */
  async open(machineId, threadId) {
    const machine = this.set.handleFor(machineId)
    const { listeners } = this.follow(machineId)
    const screen = { state: emptyThreadState(), early: [] }
    const take = event => {
      if (event.thread_id !== threadId) return
      if (screen.early) screen.early.push(event)
      else screen.state = applyEvent(screen.state, event)
    }
    listeners.add(take)
    machine.showThreads([threadId])
    screen.state = seedFromGet(await machine.call('threads.get', { thread_id: threadId, page_budget: { turns: 10, max_rows: 500, max_bytes: 1024 * 1024 } }))
    for (const event of screen.early.splice(0)) screen.state = applyEvent(screen.state, event)
    screen.early = undefined
    screen.text = () => said(screen.state)
    screen.shows = part => until(() => `the thread to show "${part}". It shows "${screen.text().slice(-300)}"`, () => screen.text().includes(part), look => {
      listeners.add(look)
      return () => listeners.delete(look)
    })
    screen.close = () => {
      listeners.delete(take)
      machine.showThreads([])
    }
    return screen
  }
}

/** What the agent said in a thread, as a person reads it. */
const said = ({ blocks }) => blocks.filter(block => block.kind === 'assistant').map(block => block.text).join('\n')
