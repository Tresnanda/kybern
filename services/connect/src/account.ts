import { DurableObject } from 'cloudflare:workers'
import { clock, iso, today } from './clock.ts'
import { bytes, fourDigits, verify } from './crypto.ts'
import { type Env, limits, loginAt, meterOf, roomOf } from './env.ts'
import { close, type Account as Person, type Code, type Device, type Directory, type Join, type Joined, type Kind, type Machine, type Waiting } from './wire.ts'

/** `unconfirmed`: it came by link and no computer allowed it, or one like that brought it. The others let it wait. */
type Member = Omit<Join, 'kind'> & { added: number; unconfirmed?: true }
/** A computer that came by link, and the answer of a computer of the account once there is one. `login`: its sign-in's object. */
type Asking = Omit<Join, 'kind'> & { login: string; code: string; asked: number; until: number; answer?: { allow: boolean; unconfirmed: boolean } }
type Book = {
  id: string; login: string; revision: number; machines: Record<string, Member>; devices: Record<string, Member>
  waiting: Record<string, Asking>
  /** The sign-ins that were finished, each until its code has run out. */
  used: Record<string, number>
}

/** A sign-in that is being finished: its code and its secret were right. */
export type Finish = {
  nonce: string; login: string; link: boolean
  /** When GitHub answered, and when the code runs out. */
  at: number; until: number
  /** Its ten minutes aren't over. Later it can only hear what was decided. */
  fresh: boolean
}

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

/**
 * What is left of a deleted account until its day is over, so that deleting it doesn't start the day anew. `deleted`: codes
 * made before that are worth nothing.
 */
type Spent = Pick<Live, 'day' | 'used' | 'opened'> & { deleted: number }

/** Rooms that haven't heard about a change yet, each with the revision it has to hear. */
type Outbox = { account: string; rooms: Record<string, number>; tries: number }

export type Ticket = { a: string; h: string; r: 'link' | 'peer'; k: Kind; i: string; s: string; n: string; e: number }
export type Opened = { seq: number; revision: number; directory?: Directory } | { close: number } | { used: true }
export type Lease = { day: number; left: number } | { close: number }
export type Left = { role: 'link' | 'peer'; host: string; id: string; seq: number; day: number; left: number }

export type Op =
  | { do: 'directory' | 'delete_account' }
  | { do: 'rename'; name: string }
  | { do: 'remove' | 'confirm'; kind: Kind; id: string }
  | { do: 'decide'; id: string; code: string; allow: boolean }
  | { do: 'invite'; nonce: string; kind: Kind; until: number }
  | { do: 'ticket'; host?: string }
export type Done = { caller: { kind: Kind; key: string }; directory?: Directory }
type Failed = { error: Code }
/** It is not on the account yet: a computer that is has to allow it. */
export type Asked = { waiting: true; code: string; machines: string[]; expires_at: string }

const KEEP_TELLING = 10
const KEEP_INVITES = 32
/** Computers that can wait to be allowed at a time, and for how long. */
const KEEP_WAITING = 4
export const WAITING_FOR = 10 * 60_000
/** How long a link may be new before a peer that finds no link proves that it was lost without a word. */
const SETTLED = 60_000

/** Nobody answered yet, and somebody still may. */
const undecided = ({ answer, until }: Asking): boolean => !answer && until > clock.now()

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
        return { ...done, directory: this.directory(book, me.kind === 'machine') }
      case 'ticket': {
        if (op.host === undefined) return me.kind === 'machine' ? this.spare() ?? { ...done, directory: this.directory(book, true) } : { error: 'bad_request' }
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
      case 'decide': {
        if (me.kind !== 'machine') return { error: 'unauthorized' }
        const asking = Object.hasOwn(book.waiting, op.id) ? book.waiting[op.id] : undefined
        if (!asking || !undecided(asking) || asking.code !== op.code) return { error: 'not_found' }
        asking.answer = { allow: op.allow, unconfirmed: !!me.member.unconfirmed }
        await this.changed(book, [], false)
        // If this gets lost, it asks by itself when its socket opens again.
        await loginAt(this.env, asking.login).decided().catch(() => {})
        return done
      }
      case 'confirm': {
        if (me.kind !== 'machine') return { error: 'unauthorized' }
        const known = this.member(book, op.id)
        if (known?.kind !== op.kind) return { error: 'not_found' }
        // Whoever isn't confirmed can't vouch for anybody, itself included.
        if (me.member.unconfirmed) return { error: 'bad_request' }
        if (known.member.unconfirmed) {
          delete known.member.unconfirmed
          await this.changed(book)
        }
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

  /**
   * Somebody proved to GitHub who they are, and whoever started the sign-in holds the proof. This is the only way in
   * besides an invite. It can be asked again with the same code: for an answer that got lost, and for what was decided.
   */
  async finish(person: Person, by: Finish, join: Join, signUp: boolean): Promise<Joined | Asked | Failed> {
    if (by.at <= (this.ctx.storage.kv.get<Spent>('spent')?.deleted ?? -1)) return { error: 'expired' }
    let book = this.book()
    if (!book) {
      if (!signUp) return { error: 'sign_up_off' }
      // Directories of a deleted account may still be on their way to its rooms; the new ones have to count as newer.
      const last = Math.max(0, ...Object.values(this.outbox()?.rooms ?? {}))
      book = { ...person, revision: last, machines: {}, devices: {}, waiting: {}, used: {} }
    }
    const now = clock.now()
    const refused = this.refused(book, join)
    const asking = Object.hasOwn(book.waiting, join.id) ? book.waiting[join.id] : undefined

    if ((book.used[by.nonce] ?? 0) > now) {
      if (asking?.login !== by.login || asking.signing_key !== join.signing_key || asking.connect_key !== join.connect_key) {
        return this.member(book, join.id)?.member.connect_key === join.connect_key && !refused ? this.joined(book) : { error: 'used' }
      }
      if (!asking.answer) return undecided(asking) ? this.asked(book, asking) : { error: 'expired' }
      if (!asking.answer.allow) return { error: 'refused' }
      if (refused) return refused
      delete book.waiting[join.id]
      return this.add(book, join, asking.answer.unconfirmed)
    }

    if (!by.fresh) return { error: 'expired' }
    if (refused) return refused
    const renamed = book.login !== person.login
    book.login = person.login
    book.used = Object.fromEntries(Object.entries(book.used).filter(([, until]) => until > now))
    book.used[by.nonce] = by.until
    // One that is on the account already proved that it has the key it was added with.
    if (!by.link || this.member(book, join.id) || !Object.keys(book.machines).length) return this.add(book, join, by.link, renamed)

    book.waiting = Object.fromEntries(Object.entries(book.waiting).filter(([, { until }]) => until > now))
    const others = Object.entries(book.waiting).filter(([id, other]) => id !== join.id && undecided(other))
    if (asking && undecided(asking) && asking.signing_key !== join.signing_key) return { error: 'id_taken' }
    if (others.length >= KEEP_WAITING) return { error: 'too_many_waiting' }
    const { kind: _, ...keys } = join
    const taken = new Set(others.map(([, { code }]) => code))
    let code
    do code = fourDigits()
    while (taken.has(code))
    const waits: Asking = { ...keys, login: by.login, code, asked: now, until: now + WAITING_FOR }
    book.waiting[join.id] = waits
    await this.changed(book, [], false)
    return this.asked(book, waits)
  }

  /** Whoever started a sign-in by link gave up. */
  async withdraw(login: string): Promise<void> {
    const book = this.book()
    const [id, asking] = Object.entries(book?.waiting ?? {}).find(([, asking]) => asking.login === login) ?? []
    if (!book || !id || !asking) return
    const shown = undecided(asking)
    delete book.waiting[id]
    if (shown) await this.changed(book, [], false)
    else this.ctx.storage.kv.put('book', book)
  }

  private joined = (book: Book): Joined => ({ account: { id: book.id, login: book.login }, directory: this.directory(book) })
  /** All that somebody who waits hears about the account: who can allow it. */
  private asked = (book: Book, { code, until }: Asking): Asked =>
    ({ waiting: true, code, machines: Object.values(book.machines).map(({ name }) => name), expires_at: iso(until) })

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
    return this.add(book, join, !!book.machines[invite.by]?.unconfirmed)
  }

  private refused(book: Book, join: Join): Failed | undefined {
    const known = this.member(book, join.id)
    if (known) return known.kind === join.kind && known.member.signing_key === join.signing_key ? undefined : { error: 'id_taken' }
    const { machines, devices } = limits(this.env)
    if (join.kind === 'machine' && Object.keys(book.machines).length >= machines) return { error: 'too_many_machines' }
    if (join.kind === 'device' && Object.keys(book.devices).length >= devices) return { error: 'too_many_devices' }
    return undefined
  }

  /** Puts it on the account. `unconfirmed`: nobody vouches for it, which takes nothing from one that is confirmed already. */
  private async add(book: Book, { kind, ...join }: Join, unconfirmed: boolean, renamed = false): Promise<Joined> {
    const into = kind === 'machine' ? book.machines : book.devices
    const before = Object.hasOwn(into, join.id) ? into[join.id] : undefined
    const member: Member = { ...join, added: before?.added ?? clock.now(), ...unconfirmed && (!before || before.unconfirmed) && { unconfirmed: true } }
    into[join.id] = member
    if (renamed || JSON.stringify(member) !== JSON.stringify(before)) await this.changed(book)
    // That the sign-in was used has to be kept also when nothing else is new.
    else this.ctx.storage.kv.put('book', book)
    return this.joined(book)
  }

  // --- Telling the rooms

  /**
   * Writes a changed book and tells every room. The note of who has to hear it is kept until they did; without `surely` it
   * is only made for a room that failed, which saves four rows where a loss does no harm.
   */
  private async changed(book: Book, gone: string[] = [], surely = true): Promise<void> {
    book.revision = Math.max(book.revision + 1, clock.now())
    this.ctx.storage.kv.put('book', book)
    const rooms = this.outbox()?.rooms ?? {}
    for (const host of [...Object.keys(book.machines), ...gone]) rooms[host] = book.revision
    await this.tell({ account: book.id, rooms, tries: 0 }, surely)
  }

  private async tell(outbox: Outbox, surely = true): Promise<void> {
    const rooms = Object.entries(outbox.rooms)
    if (!rooms.length) return
    const noted = surely || !!this.outbox()
    const note = async (outbox: Outbox) => {
      this.ctx.storage.kv.put('outbox', outbox)
      await this.ctx.storage.setAlarm(Date.now() + 30_000 * 2 ** outbox.tries)
    }
    if (noted) await note(outbox)
    const book = this.book()
    const directory: Directory = book
      ? this.directory(book, true)
      : { revision: Math.max(...Object.values(outbox.rooms)), account: { id: outbox.account, login: '' }, machines: [], devices: [] }
    const heard = await Promise.all(rooms.map(async ([host]) => {
      try {
        return { host, linked: await roomOf(this.env, outbox.account, host).update(directory) }
      } catch {
        return undefined
      }
    }))

    // A note made meanwhile names every room with something newer.
    const left = this.outbox() ?? (noted ? undefined : outbox)
    if (!left) return
    for (const room of heard) {
      if (room && (left.rooms[room.host] ?? Infinity) <= directory.revision) delete left.rooms[room.host]
      if (room && !room.linked) this.unlinked(room.host)
    }
    if (Object.keys(left.rooms).length) {
      if (left === outbox) await note(left)
      else this.ctx.storage.kv.put('outbox', left)
    } else if (left === outbox) {
      // Everybody heard it, and there is no note to take away.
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

  /** Deletes everything but the day's two counts and the time, and those at midnight, or later if a code may still be out. */
  private async wipe(): Promise<void> {
    const { day, used, opened } = this.live()
    const now = clock.now()
    const deleted = this.book() ? now : this.ctx.storage.kv.get<Spent>('spent')?.deleted ?? now
    const until = Math.max(used || opened ? (day + 1) * 86_400_000 : 0, deleted + 2 * WAITING_FOR)
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
    if (until <= now) return
    this.ctx.storage.kv.put<Spent>('spent', { day, used, opened, deleted })
    await this.ctx.storage.setAlarm(Date.now() + until - now)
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
    return { seq, revision: book.revision, ...ticket.r === 'link' && { directory: this.directory(book, true) } }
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

  private book(): Book | undefined {
    const kept = this.ctx.storage.kv.get<Book>('book')
    // One that was stored before there was anything new here doesn't have it.
    return kept && { ...kept, waiting: kept.waiting ?? {}, used: kept.used ?? {} }
  }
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

  /** `waiting` is for computers, which can allow somebody. */
  private directory(book: Book, forMachine = false): Directory {
    const { links, seen } = this.live()
    const known = ({ id, name, os, signing_key, connect_key, added, unconfirmed }: Member): Device => ({
      id, name, os, signing_key, connect_key, added_at: iso(added), last_active_at: iso(links[id] ? clock.now() : seen[id] ?? added),
      ...unconfirmed && { unconfirmed },
    })
    const waiting = forMachine ? Object.values(book.waiting).filter(undecided) : []
    return {
      revision: book.revision,
      account: { id: book.id, login: book.login },
      machines: Object.values(book.machines).map((machine): Machine => ({ ...known(machine), cert: machine.cert ?? '', online: !!links[machine.id] })),
      devices: Object.values(book.devices).map(known),
      ...waiting.length && {
        waiting: waiting.map(({ id, name, os, signing_key, connect_key, code, asked, until }): Waiting =>
          ({ id, name, os, signing_key, connect_key, code, asked_at: iso(asked), expires_at: iso(until) })),
      },
    }
  }
}
