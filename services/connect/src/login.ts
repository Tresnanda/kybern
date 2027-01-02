import { DurableObject } from 'cloudflare:workers'
import { clock } from './clock.ts'
import { accountOf, type Env, signUpOn } from './env.ts'
import type { Account, Code, Join, Joined, Kind } from './wire.ts'

type State = { expires: number; code: string } & (
  | { at: 'open' | 'joining'; join: Join }
  | { at: 'done'; account: string; id: string }
  | { at: 'failed'; why: Code }
)

const WAITERS = 4
/** Whoever waits has nothing to say but `p`, which never gets here. Some messages may be under way when it is hung up on. */
const LATE = 20

/** One sign-in, from the moment something asks to be added until ten minutes later. */
export class Login extends DurableObject<Env> {
  async start(join: Join, code: string, expires: number): Promise<void> {
    this.ctx.storage.kv.put<State>('login', { at: 'open', join, code, expires })
    await this.ctx.storage.setAlarm(expires + 1_000)
  }

  /** What the page shows. */
  page(): { kind: Kind; name: string; code: string } | 'finished' | null {
    const login = this.login()
    if (!login) return null
    return login.at === 'open' ? { kind: login.join.kind, name: login.join.name, code: login.code } : 'finished'
  }

  /** GitHub said who is at the browser. The first one counts. */
  async finish(person: Account): Promise<{ name: string; kind: Kind } | { error: Code; kind?: Kind }> {
    const login = this.login()
    if (!login) return { error: 'expired' }
    if (login.at !== 'open') return { error: 'used' }
    const { join, code, expires } = login
    this.ctx.storage.kv.put<State>('login', { ...login, at: 'joining' })
    let joined: Joined | { error: Code }
    try {
      joined = await accountOf(this.env, person.id).join(person, join, signUpOn(this.env))
    } catch (error) {
      if (this.login()) this.ctx.storage.kv.put<State>('login', login)
      throw error
    }
    const ended: State = 'error' in joined
      ? { at: 'failed', why: joined.error, code, expires }
      : { at: 'done', account: person.id, id: join.id, code, expires }
    if (this.login()) this.ctx.storage.kv.put('login', ended)
    this.say('error' in joined ? { t: 'failed', code: joined.error } : { t: 'done', ...joined })
    return 'error' in joined ? { error: joined.error, kind: join.kind } : { name: join.name, kind: join.kind }
  }

  /** The socket of whoever is waiting. It sleeps with the object. */
  override async fetch(): Promise<Response> {
    const login = this.login()
    const joined = login?.at === 'done' ? await accountOf(this.env, login.account).joined(login.id) : undefined
    const { 0: client, 1: socket } = new WebSocketPair()
    const waiting = this.ctx.getWebSockets()
    if (waiting.length >= WAITERS) waiting[0]?.close(1000)
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('p', 'q'))
    this.ctx.acceptWebSocket(socket)
    if (!login) this.say({ t: 'failed', code: 'expired' })
    else if (login.at === 'failed') this.say({ t: 'failed', code: login.why })
    else if (login.at === 'done') this.say(joined ? { t: 'done', ...joined } : { t: 'failed', code: 'not_found' })
    return new Response(null, { status: 101, webSocket: client })
  }

  async cancel(): Promise<void> {
    this.say({ t: 'failed', code: 'expired' })
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
  }

  override alarm(): Promise<void> {
    return this.cancel()
  }

  /** Anybody can start a sign-in, and each message is billed: the first one ends the socket, and a flood the connection. */
  override webSocketMessage(socket: WebSocket): void {
    const heard = (socket.deserializeAttachment() as number | null ?? 0) + 1
    socket.serializeAttachment(heard)
    if (heard > LATE) this.ctx.abort('messages on a sign-in')
    this.hang(socket, 1008)
  }

  override webSocketClose(socket: WebSocket): void {
    this.hang(socket, 1000)
  }

  private hang(socket: WebSocket, code: number): void {
    try {
      socket.close(code)
    } catch {
      // Already closed.
    }
  }

  private say(message: object): void {
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.send(JSON.stringify(message))
        socket.close(1000)
      } catch {
        // It left.
      }
    }
  }

  private login(): State | undefined {
    const login = this.ctx.storage.kv.get<State>('login')
    return login && login.expires > clock.now() ? login : undefined
  }
}
