import { DurableObject } from 'cloudflare:workers'
import type { Left, Ticket } from './account.ts'
import { today } from './clock.ts'
import { accountOf, type Env, limits, relayOn } from './env.ts'
import { close, refuse, type Directory, type Kind } from './wire.ts'

/** What the room knows about a socket. It is kept on the socket, where it survives the room leaving memory. */
type Seat = {
  role: 'link' | 'peer'
  account: string
  host: string
  kind: Kind
  id: string
  key: string
  /** The account's order of connections: of two links, or two sockets of one peer, the higher one stays. */
  seq: number
  /** The newest directory this socket was checked against. */
  rev: number
  /** A peer's channel; on a link, the next one to give out. */
  ch: number
  /** Messages this socket may still send on that day. */
  day: number
  left: number
  /** Closed by this room and reported: whatever still arrives on it is ignored. */
  gone?: true
  /** What arrived on it since. */
  late?: number
}

const LONGEST_TEXT = 4096
/** Messages that may still be under way when a socket is closed. */
const LATE = 100

const seatOf = (socket: WebSocket) => socket.deserializeAttachment() as Seat
const keep = (socket: WebSocket, seat: Seat) => socket.serializeAttachment(seat)

const tell = (socket: WebSocket, message: string | Uint8Array) => {
  try {
    socket.send(message)
  } catch {
    // It is closing. Its own close event cleans up.
  }
}
const hang = (socket: WebSocket, code: number) => {
  try {
    socket.close(code)
  } catch {
    // Already closed.
  }
}

const channelTag = (ch: number) => `c${ch}`
const open = (seat: Seat) => JSON.stringify({ t: 'open', ch: seat.ch, peer: { kind: seat.kind, id: seat.id } })
const READY = '{"t":"ready"}'
const WAITING = '{"t":"waiting"}'

const listed = ({ machines, devices }: Directory, { kind, id, key }: Seat): boolean =>
  (kind === 'machine' ? machines : devices).some(member => member.id === id && member.signing_key === key)

/**
 * One host's room: its link and its peers' sockets. It forwards what it can't read.
 *
 * It costs nothing while nobody sends, and must stay that way: no timers, alarms, `fetch` or storage here, and no state
 * outside the sockets' attachments. The only calls out are the short ones to the account.
 */
export class Room extends DurableObject<Env> {
  /** Only while a socket is being let in, which keeps the room awake: the newest directory that arrived meanwhile. */
  private entering = 0
  private news: Directory | undefined

  override async fetch(request: Request): Promise<Response> {
    const ticket = JSON.parse(request.headers.get('x-kybern-ticket') ?? '') as Ticket
    this.entering++
    let opened, news
    try {
      opened = await accountOf(this.env, ticket.a).open(ticket, !!this.link())
    } finally {
      news = this.news
      if (!--this.entering) this.news = undefined
    }
    if ('used' in opened) return refuse('used', 401)

    // Nothing below waits, so no other event can come in between.
    const { 0: client, 1: socket } = new WebSocketPair()
    const answer = new Response(null, { status: 101, webSocket: client })
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('p', 'q'))
    const seat: Seat = {
      role: ticket.r, account: ticket.a, host: ticket.h, kind: ticket.k, id: ticket.i, key: ticket.s,
      seq: 0, rev: 0, ch: 0, day: 0, left: 0,
    }
    const turnAway = (code: number) => {
      this.ctx.acceptWebSocket(socket)
      keep(socket, { ...seat, gone: true })
      hang(socket, code)
      return answer
    }
    if ('close' in opened) return turnAway(opened.close)
    seat.seq = opened.seq
    seat.rev = opened.revision
    if (news && news.revision > seat.rev) {
      if (!listed(news, seat)) return turnAway(close.removed)
      seat.rev = news.revision
    }

    if (seat.role === 'link') {
      const old = this.link()
      if (old && seatOf(old).seq > seat.seq) return turnAway(close.replaced)
      if (old) this.end(old, close.replaced)
      const peers = this.peers()
      seat.ch = this.freeChannel(peers)
      this.ctx.acceptWebSocket(socket, ['link'])
      keep(socket, seat)
      const directory = news && news.revision > opened.revision ? news : opened.directory
      tell(socket, JSON.stringify({ t: 'directory', directory }))
      for (const peer of peers) {
        tell(socket, open(seatOf(peer)))
        tell(peer, READY)
      }
      return answer
    }

    const before = this.peers().find(peer => {
      const { kind, id } = seatOf(peer)
      return kind === seat.kind && id === seat.id
    })
    if (before && seatOf(before).seq > seat.seq) return turnAway(close.replaced)
    if (before) this.end(before, close.replaced)
    const peers = this.peers()
    if (peers.length >= limits(this.env).peers) return turnAway(close.tooManyPeers)
    const link = this.link()
    if (link) {
      const host = seatOf(link)
      seat.ch = host.ch++
      keep(link, host)
    } else {
      seat.ch = this.freeChannel(peers)
    }
    this.ctx.acceptWebSocket(socket, ['peer', channelTag(seat.ch)])
    keep(socket, seat)
    if (link) tell(link, open(seat))
    tell(socket, link ? READY : WAITING)
    return answer
  }

  /** The account's directory changed. Sockets of whoever is no longer in it end. Answers whether the host is linked. */
  update(directory: Directory): boolean {
    if (this.entering && !(this.news && this.news.revision > directory.revision)) this.news = directory
    for (const socket of [...this.peers(), ...this.links()]) {
      const seat = seatOf(socket)
      if (seat.gone || seat.rev >= directory.revision) continue
      if (!listed(directory, seat)) {
        this.end(socket, close.removed)
        // Peers of a removed host are still welcome on the account: they ask again and learn that it is gone.
        if (seat.role === 'link') this.endPeers(close.hostRemoved)
        continue
      }
      keep(socket, { ...seat, rev: directory.revision })
      if (seat.role === 'link') tell(socket, JSON.stringify({ t: 'directory', directory }))
    }
    const host = this.peers()[0]
    if (host && !directory.machines.some(({ id }) => id === seatOf(host).host) && seatOf(host).rev <= directory.revision) {
      this.endPeers(close.hostRemoved)
    }
    return !!this.link()
  }

  override async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const seat = seatOf(socket)
    if (seat.gone) return this.late(socket, seat)
    if (!relayOn(this.env)) {
      for (const link of this.links()) this.end(link, close.relayOff)
      return this.endPeers(close.relayOff)
    }
    const heading = seat.role === 'link' ? 4 : 0
    const allowed = typeof message === 'string'
      ? seat.role === 'link' && message.length <= LONGEST_TEXT
      : message.byteLength >= heading && message.byteLength <= heading + limits(this.env).messageBytes
    if (!allowed) return this.lose(socket, close.badMessage)

    const day = today()
    if (seat.left > 0 && seat.day >= day) return this.forward(socket, seat, message)
    // Nothing else runs in the room until the account answered, so messages keep their order.
    await this.ctx.blockConcurrencyWhile(async () => {
      let lease
      try {
        lease = await accountOf(this.env, seat.account).lease(seat.id, seat.key, day)
      } catch {
        lease = { close: close.tryLater }
      }
      if ('close' in lease) {
        // Without its link nobody in the room can be served today. They should hear why, not that the host is offline.
        const over = lease.close === close.personLimit || lease.close === close.serviceLimit
        if (seat.role === 'link' && over) this.endPeers(lease.close)
        return this.lose(socket, lease.close)
      }
      this.forward(socket, { ...seat, ...lease }, message)
    })
  }

  override webSocketClose(socket: WebSocket, code: number): void {
    const seat = seatOf(socket)
    if (!seat.gone) {
      this.lose(socket, code >= 3000 && code < 5000 ? code : 1000)
    } else {
      hang(socket, 1000)
    }
  }

  override webSocketError(socket: WebSocket): void {
    this.webSocketClose(socket, 1006)
  }

  private forward(socket: WebSocket, seat: Seat, message: string | ArrayBuffer): void {
    seat.left--
    keep(socket, seat)
    if (typeof message === 'string') return this.command(socket, message)
    if (seat.role === 'link') {
      const peer = this.peer(new DataView(message).getUint32(0))
      // A peer that just left: the host hears about it, or already did.
      if (peer) tell(peer, new Uint8Array(message, 4))
      return
    }
    const link = this.link()
    if (!link) return
    const framed = new Uint8Array(4 + message.byteLength)
    new DataView(framed.buffer).setUint32(0, seat.ch)
    framed.set(new Uint8Array(message), 4)
    tell(link, framed)
  }

  private command(socket: WebSocket, text: string): void {
    let said
    try {
      said = JSON.parse(text) as { t?: unknown; ch?: unknown; code?: unknown } | null
    } catch {
      said = null
    }
    if (typeof said?.t !== 'string') return this.lose(socket, close.badMessage)
    // A newer daemon may say things this service doesn't know yet.
    if (said.t !== 'close' || typeof said.ch !== 'number') return
    const peer = this.peer(said.ch)
    const code = Number.isInteger(said.code) && (said.code as number) >= 3000 && (said.code as number) < 5000 ? said.code as number : 1000
    if (peer) this.end(peer, code, false)
  }

  /** Ends a socket, tells the host when a peer left, and reports to the account what was not used. Once per socket. */
  private end(socket: WebSocket, code: number, tellHost = true): void {
    const seat = seatOf(socket)
    if (seat.gone) return
    keep(socket, { ...seat, gone: true })
    hang(socket, code)
    if (seat.role === 'peer' && tellHost) {
      const link = this.link()
      if (link) tell(link, JSON.stringify({ t: 'close', ch: seat.ch }))
    }
    const { role, host, id, seq, day, left } = seat
    const report: Left = { role, host, id, seq, day, left }
    // If this gets lost the messages stay counted, which is the safe side.
    this.ctx.waitUntil(accountOf(this.env, seat.account).left(report).catch(() => {}))
  }

  /**
   * A client can ignore the close frame and go on sending for as long as it likes. Every message wakes the room, which
   * is billed, and none is counted any more. Nothing takes the connection from it but dropping the whole room: everybody
   * else in it is on the same account and dials again.
   */
  private late(socket: WebSocket, seat: Seat): void {
    const late = (seat.late ?? 0) + 1
    keep(socket, { ...seat, late })
    if (late > LATE) this.ctx.abort('messages after the close')
  }

  private endPeers(code: number): void {
    for (const peer of this.peers()) this.end(peer, code)
  }

  /** Ends a socket; when it was the link, the peers wait for the next one. */
  private lose(socket: WebSocket, code: number): void {
    this.end(socket, code)
    if (seatOf(socket).role === 'link' && !this.link()) for (const peer of this.peers()) tell(peer, WAITING)
  }

  private links = () => this.ctx.getWebSockets('link').filter(socket => !seatOf(socket).gone)
  private peers = () => this.ctx.getWebSockets('peer').filter(socket => !seatOf(socket).gone)
  private link = (): WebSocket | undefined => this.links()[0]
  private peer = (ch: number) => this.ctx.getWebSockets(channelTag(ch)).find(socket => !seatOf(socket).gone)
  private freeChannel = (peers: WebSocket[]) => 1 + Math.max(0, ...peers.map(peer => seatOf(peer).ch))
}
