import { DurableObject } from 'cloudflare:workers'
import { clock, iso, today } from './clock.ts'
import { bytes, verify } from './crypto.ts'
import { type Env, limits, meterOf, roomOf } from './env.ts'
import { close, type Account as Person, type Code, type Device, type Directory, type Join, type Joined, type Kind, type Machine } from './wire.ts'

type Member = Omit<Join, 'kind'> & { added: number }
type Book = { id: string; login: string; revision: number; machines: Record<string, Member>; devices: Record<string, Member> }

/** What changes with every connection, apart from the book so that a write stays small. */
type Live = {
  day: number
  /** Messages of the day that were handed to sockets, and those taken from the service's total but not handed out yet. */
  used: number
  pool: number
  /** Connections opened on the day. */
  opened: number
  /** The day on which the service had nothing left. */
  full: number
  seq: number
  links: Record<string, { seq: number; at: number }>
  seen: Record<string, number>
  tickets: Record<string, number>
  invites: Record<string, { kind: Kind; by: string; until: number }>
}

/** What is left of a deleted account until its day is over, so that deleting it doesn't start the day anew. */
type Spent = Pick<Live, 'day' | 'used' | 'opened'>

/** Rooms that haven't heard about a change yet, each with the revision it has to hear. */
type Outbox = { account: string; rooms: Record<string, number>; tries: number }

export type Ticket = { a: string; h: string; r: 'link' | 'peer'; k: Kind; i: string; s: string; n: string; e: number }
export type Opened = { seq: number; revision: number; directory?: Directory } | { close: number } | { used: true }
export type Lease = { day: number; left: number } | { close: number }
export type Left = { role: 'link' | 'peer'; host: string; id: string; seq: number; day: number; left: number }

export type Op =
  | { do: 'directory' | 'delete_account' }
  | { do: 'rename'; name: string }
  | { do: 'remove'; kind: Kind; id: string }
  | { do: 'invite'; nonce: string; kind: Kind; until: number }
  | { do: 'ticket'; host?: string }
export type Done = { caller: { kind: Kind; key: string }; directory?: Directory }
type Failed = { error: Code }

const KEEP_TELLING = 10
const KEEP_INVITES = 32
/** How long a link may be new before a peer that finds no link proves that it was lost without a word. */
const SETTLED = 60_000

const keysOf = (book: Book | undefined) => ({ machines: book?.machines ?? {}, devices: book?.devices ?? {} })

/** One person: their machines and devices, and how much of the day they used. It has no sockets and keeps nothing in memory. */
export class Account extends DurableObject<Env> {
  // --- People and their things

  /** A signed call. The signature is checked here because the key is here. */
  async call(caller: { id: string; text: string; signature: Uint8Array<ArrayBuffer> }, op: Op): Promise<Done | Failed> {
    const claimed = this.member(this.book(), caller.id)
    if (!claimed || !await verify(claimed.member.signing_key, caller.signature, bytes(caller.text))) return { error: 'unauthorized' }
    const book = this.book()
    const me = this.member(book, caller.id)
    if (!book || me?.member.signing_key !== claimed.member.signing_key) return { error: 'unauthorized' }
    const done: Done = { caller: { kind: me.kind, key: me.member.signing_key } }

    switch (op.do) {
      case 'directory':
        return { ...done, directory: this.directory(book) }
      case 'ticket': {
        if (op.host === undefined) return me.kind === 'machine' ? this.spare() ?? { ...done, directory: this.directory(book) } : { error: 'bad_request' }
        if (op.host === caller.id) return { error: 'bad_request' }
        if (!Object.hasOwn(book.machines, op.host)) return { error: 'not_found' }
        return this.spare() ?? done
      }
      case 'invite': {
        if (me.kind !== 'machine') return { error: 'unauthorized' }
        const live = this.live()
        live.invites = Object.fromEntries(Object.entries(live.invites).filter(([, { until }]) => until > clock.now()).slice(1 - KEEP_INVITES))
        live.invites[op.nonce] = { kind: op.kind, by: caller.id, until: op.until }
        this.save(live)
        return done
      }
      case 'rename':
        if (me.member.name !== op.name) {
          me.member.name = op.name
          await this.changed(book)
        }
        return done
      case 'remove': {
        const from = op.kind === 'machine' ? book.machines : book.devices
        if (!Object.hasOwn(from, op.id)) return { error: 'not_found' }
        delete from[op.id]
        const live = this.live()
        delete live.links[op.id]
        delete live.seen[op.id]
        for (const [nonce, { by }] of Object.entries(live.invites)) if (by === op.id) delete live.invites[nonce]
        this.save(live)
        await this.changed(book, op.kind === 'machine' ? [op.id] : [])
        return done
      }
      case 'delete_account': {
        const rooms = this.outbox()?.rooms ?? {}
        for (const host of Object.keys(book.machines)) rooms[host] = book.revision + 1
        await this.wipe()
        await this.tell({ account: book.id, rooms, tries: 0 })
        return done
      }
    }
  }

  /** Somebody proved to GitHub who they are. */
  async join(person: Person, join: Join, signUp: boolean): Promise<Joined | Failed> {
    let book = this.book()
    if (!book) {
      if (!signUp) return { error: 'sign_up_off' }
      // Directories of a deleted account may still be on their way to its rooms; the new ones have to count as newer.
      const last = Math.max(0, ...Object.values(this.outbox()?.rooms ?? {}))
      book = { ...person, revision: last, machines: {}, devices: {} }
    }
    const renamed = book.login !== person.login
    book.login = person.login
    return this.add(book, join, renamed)
  }

  async redeem(nonce: string, join: Join): Promise<Joined | Failed> {
    const book = this.book()
    const live = this.live()
    const invite = live.invites[nonce]
    if (!book || !invite) return { error: 'used' }
    if (invite.until <= clock.now()) return { error: 'expired' }
    if (invite.kind !== join.kind) return { error: 'bad_request' }
    const refused = this.refused(book, join)
    if (refused) return refused
    delete live.invites[nonce]
    this.save(live)
    return this.add(book, join)
  }

  /** What a finished sign-in hands over, looked up again for a client that lost the first answer. */
  joined(id: string): Joined | null {
    const book = this.book()
    return book && this.member(book, id) ? { account: { id: book.id, login: book.login }, directory: this.directory(book) } : null
  }

  private refused(book: Book, join: Join): Failed | undefined {
    const known = this.member(book, join.id)
    if (known) return known.kind === join.kind && known.member.signing_key === join.signing_key ? undefined : { error: 'id_taken' }
    const { machines, devices } = limits(this.env)
    if (join.kind === 'machine' && Object.keys(book.machines).length >= machines) return { error: 'too_many_machines' }
    if (join.kind === 'device' && Object.keys(book.devices).length >= devices) return { error: 'too_many_devices' }
    return undefined
  }

  private async add(book: Book, { kind, ...join }: Join, renamed = false): Promise<Joined | Failed> {
    const refused = this.refused(book, { kind, ...join })
    if (refused) return refused
    const into = kind === 'machine' ? book.machines : book.devices
    const before = Object.hasOwn(into, join.id) ? into[join.id] : undefined
    const member: Member = { ...join, added: before?.added ?? clock.now() }
    if (renamed || JSON.stringify(member) !== JSON.stringify(before)) {
      into[join.id] = member
      await this.changed(book)
    }
    return { account: { id: book.id, login: book.login }, directory: this.directory(book) }
  }

  // --- Telling the rooms

  /** Writes a changed book and tells every room. The note of who has to hear it is kept until they did. */
  private async changed(book: Book, gone: string[] = []): Promise<void> {
    book.revision = Math.max(book.revision + 1, clock.now())
    this.ctx.storage.kv.put('book', book)
    const rooms = this.outbox()?.rooms ?? {}
    for (const host of [...Object.keys(book.machines), ...gone]) rooms[host] = book.revision
    await this.tell({ account: book.id, rooms, tries: 0 })
  }

  private async tell(outbox: Outbox): Promise<void> {
    const rooms = Object.entries(outbox.rooms)
    if (!rooms.length) return
    this.ctx.storage.kv.put('outbox', outbox)
    await this.ctx.storage.setAlarm(Date.now() + 30_000 * 2 ** outbox.tries)
    const book = this.book()
    const directory: Directory = book
      ? this.directory(book)
      : { revision: Math.max(...Object.values(outbox.rooms)), account: { id: outbox.account, login: '' }, machines: [], devices: [] }
    const heard = await Promise.all(rooms.map(async ([host]) => {
      try {
        return { host, linked: await roomOf(this.env, outbox.account, host).update(directory) }
      } catch {
        return undefined
      }
    }))

    const left = this.outbox()
    if (!left) return
    for (const room of heard) {
      if (room && (left.rooms[room.host] ?? Infinity) <= directory.revision) delete left.rooms[room.host]
      if (room && !room.linked) this.unlinked(room.host)
    }
    if (Object.keys(left.rooms).length) {
      this.ctx.storage.kv.put('outbox', left)
    } else if (this.book()) {
      this.ctx.storage.kv.delete('outbox')
      await this.ctx.storage.deleteAlarm()
    } else {
      await this.wipe()
    }
  }

  /** Some rooms didn't hear a change. Each try waits twice as long; then the next connection has to do. */
  override async alarm(): Promise<void> {
    const outbox = this.outbox()
    if (!outbox) return this.book() ? undefined : this.wipe()
    if (outbox.tries < KEEP_TELLING) return this.tell({ ...outbox, tries: outbox.tries + 1 })
    if (this.book()) this.ctx.storage.kv.delete('outbox')
    else await this.wipe()
  }

  /** Deletes everything but the day's two counts, and those at midnight. */
  private async wipe(): Promise<void> {
    const { day, used, opened } = this.live()
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
    if (!used && !opened) return
    this.ctx.storage.kv.put<Spent>('spent', { day, used, opened })
    await this.ctx.storage.setAlarm(Date.now() + (day + 1) * 86_400_000 - clock.now())
  }

  // --- Connections. Only rooms call these.

  /** A ticket arrived at a room. It works once. */
  open(ticket: Ticket, linked: boolean): Opened {
    const book = this.book()
    const caller = this.member(book, ticket.i)
    if (!book || caller?.kind !== ticket.k || caller.member.signing_key !== ticket.s) return { close: close.removed }
    if (!Object.hasOwn(book.machines, ticket.h)) return { close: close.hostRemoved }
    const live = this.live()
    if (live.tickets[ticket.n]) return { used: true }
    const full = this.spare(live)
    if (full) return { close: full.error === 'service_limit' ? close.serviceLimit : close.personLimit }

    const now = clock.now()
    live.tickets = Object.fromEntries(Object.entries(live.tickets).filter(([, until]) => until > now))
    live.tickets[ticket.n] = ticket.e
    live.opened++
    live.seen[ticket.i] = now
    const seq = ++live.seq
    if (ticket.r === 'link') live.links[ticket.h] = { seq, at: now }
    else if (!linked && now - (live.links[ticket.h]?.at ?? now) > SETTLED) delete live.links[ticket.h]
    this.save(live)
    return { seq, revision: book.revision, ...ticket.r === 'link' && { directory: this.directory(book) } }
  }

  /**
   * The next messages for one socket. They count as used from here on, for the person and for the service, until the
   * socket gives back what is left. Anything that goes wrong in between leaves them used.
   */
  async lease(id: string, key: string, asked: number): Promise<Lease> {
    if (this.member(this.book(), id)?.member.signing_key !== key) return { close: close.removed }
    const { lease, accountMessages } = limits(this.env)
    let live = this.live(asked)
    if (live.used >= accountMessages) return { close: close.personLimit }
    if (live.pool < lease / 4) {
      const taken = await meterOf(this.env).take(live.day, lease)
      // Others were served while the meter answered, so what was read before is old.
      live = this.live(taken.day)
      if (taken.day === live.day) live.pool += taken.got
      if (!live.pool) {
        live.full = live.day
        this.save(live)
        return { close: close.serviceLimit }
      }
    }
    const left = Math.max(0, Math.min(lease, live.pool, accountMessages - live.used))
    live.used += left
    live.pool -= left
    live.seen[id] = clock.now()
    this.save(live)
    return left ? { day: live.day, left } : { close: close.personLimit }
  }

  /** A socket is gone. A room says it once and never repeats it, so nothing is given back twice. */
  async left({ role, host, id, seq, day, left }: Left): Promise<void> {
    if (!this.member(this.book(), id)) return
    const live = this.live()
    live.seen[id] = clock.now()
    if (role === 'link' && live.links[host]?.seq === seq) delete live.links[host]
    let back = 0
    if (day === live.day) {
      live.used = Math.max(0, live.used - left)
      live.pool += left
      const { lease } = limits(this.env)
      if (live.pool >= lease) {
        back = live.pool
        live.pool = 0
      }
    }
    this.save(live)
    if (back) await meterOf(this.env).give(day, back)
  }

  /** Why nothing can be opened today, if nothing can. */
  private spare(live = this.live()): { error: 'person_limit' | 'service_limit' } | undefined {
    const { accountMessages, accountConnections } = limits(this.env)
    if (live.used >= accountMessages || live.opened >= accountConnections) return { error: 'person_limit' }
    return live.full === live.day && !live.pool ? { error: 'service_limit' } : undefined
  }

  private unlinked(host: string): void {
    const live = this.live()
    const link = live.links[host]
    if (!link || clock.now() - link.at <= SETTLED) return
    delete live.links[host]
    this.save(live)
  }

  // --- What is stored

  private book = () => this.ctx.storage.kv.get<Book>('book')
  private outbox = () => this.ctx.storage.kv.get<Outbox>('outbox')
  private save = (live: Live) => this.ctx.storage.kv.put('live', live)

  /** The day's counts start again when this clock or the caller's has reached a new day. It never goes back to an old one. */
  private live(asked = 0): Live {
    const day = Math.max(today(), asked)
    const kept = this.ctx.storage.kv.get<Live>('live')
      ?? { day, used: 0, opened: 0, ...this.ctx.storage.kv.get<Spent>('spent'), pool: 0, full: -1, seq: 0, links: {}, seen: {}, tickets: {}, invites: {} }
    return kept.day >= day ? kept : { ...kept, day, used: 0, pool: 0, opened: 0 }
  }

  private member(book: Book | undefined, id: string): { kind: Kind; member: Member } | undefined {
    const { machines, devices } = keysOf(book)
    const machine = Object.hasOwn(machines, id) ? machines[id] : undefined
    const device = Object.hasOwn(devices, id) ? devices[id] : undefined
    return machine ? { kind: 'machine', member: machine } : device && { kind: 'device', member: device }
  }

  private directory(book: Book): Directory {
    const { links, seen } = this.live()
    const known = ({ id, name, os, signing_key, connect_key, added }: Member): Device => ({
      id, name, os, signing_key, connect_key, added_at: iso(added), last_active_at: iso(links[id] ? clock.now() : seen[id] ?? added),
    })
    return {
      revision: book.revision,
      account: { id: book.id, login: book.login },
      machines: Object.values(book.machines).map((machine): Machine => ({ ...known(machine), cert: machine.cert ?? '', online: !!links[machine.id] })),
      devices: Object.values(book.devices).map(known),
    }
  }
}
