import { DurableObject } from 'cloudflare:workers'
import { clock } from './clock.ts'
import { accountOf, type Env } from './env.ts'
import type { Account, Code } from './wire.ts'

/** Who GitHub said is at the browser, and the code that finishes the sign-in with them. */
type Answered = { account: Account; code: string; until: number }

const WAITERS = 4
/** Whoever waits has nothing to say but `p`, which never gets here. Some messages may be under way when it is hung up on. */
const LATE = 20

/**
 * One sign-in by link: where its starter hears who signed in, and when to ask again. It stores nothing before GitHub
 * answered. What it knows lets nobody in; only `Account.finish` does.
 */
export class Login extends DurableObject<Env> {
  /** GitHub said who is at the browser. The first one counts. Answers whether this was it. */
  async signedIn(account: Account, code: string, until: number): Promise<boolean> {
    if (this.answered()) return false
    this.ctx.storage.kv.put<Answered>('answered', { account, code, until })
    await this.ctx.storage.setAlarm(until + 1_000)
    this.say({ t: 'signed_in', account, code })
    return true
  }

  /** A computer of the account allowed or refused it. What was decided is asked for with the code. */
  decided(): void {
    this.say({ t: 'decided' })
  }

  /** The socket of whoever is waiting. It sleeps with the object. */
  override async fetch(): Promise<Response> {
    const { 0: client, 1: socket } = new WebSocketPair()
    const waiting = this.ctx.getWebSockets()
    if (waiting.length >= WAITERS) waiting[0]?.close(1000)
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('p', 'q'))
    this.ctx.acceptWebSocket(socket)
    const answered = this.answered()
    if (answered) this.say({ t: 'signed_in', account: answered.account, code: answered.code }, [socket])
    return new Response(null, { status: 101, webSocket: client })
  }

  async cancel(): Promise<void> {
    const answered = this.answered()
    this.end('expired')
    if (!answered) return
    await accountOf(this.env, answered.account.id).withdraw(this.ctx.id.toString())
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
  }

  override async alarm(): Promise<void> {
    this.end('expired')
    await this.ctx.storage.deleteAll()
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

  private say(message: object, to = this.ctx.getWebSockets()): void {
    for (const socket of to) {
      try {
        socket.send(JSON.stringify(message))
      } catch {
        // It left.
      }
    }
  }

  private end(code: Code): void {
    this.say({ t: 'failed', code })
    for (const socket of this.ctx.getWebSockets()) this.hang(socket, 1000)
  }

  private answered(): Answered | undefined {
    const answered = this.ctx.storage.kv.get<Answered>('answered')
    return answered && answered.until > clock.now() ? answered : undefined
  }
}
