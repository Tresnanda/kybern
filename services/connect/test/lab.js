// The service as deployed, with what a test needs around it: a clock it sets, counters, real eviction by workerd itself
// (`workerd:unsafe`), and a few ways to let a call between objects fail or wait. None of it exists in `src`.
import unsafe from 'workerd:unsafe'
import { clock } from '../src/clock.ts'
import worker, { Account as RealAccount, Login as RealLogin, Meter as RealMeter, Room as RealRoom } from '../src/worker.ts'

const fresh = () => ({ rows: {}, calls: {}, limited: {} })
const lab = {
  now: undefined, vars: {}, counts: fresh(),
  /** Room.update fails. */ deaf: false,
  /** Account.left fails, as when a room dies before it reports. */ lost: false,
  /** Meter calls fail. */ meterless: false,
  /** Sockets are taken with plain accept(), the mistake that got another project billed. */ plain: false,
  /** The next Account.open answers only after `release`. */ hold: 0, held: 0,
  /** How often a limiter says yes for one key; unset means always. */ rates: {},
}
clock.now = () => lab.now ?? Date.now()

const count = (of, name, by = 1) => { lab.counts[of][name] = (lab.counts[of][name] ?? 0) + by }

/** The real storage, counting. One key read, written or deleted is one row; so is setting an alarm. */
function countedStorage(storage, label) {
  const kv = new Proxy(storage.kv, {
    get(target, name) {
      return (...args) => {
        count('rows', `${label}.${name === 'put' || name === 'delete' ? 'written' : 'read'}`)
        return target[name](...args)
      }
    },
  })
  return new Proxy(storage, {
    get(target, name) {
      if (name === 'kv') return kv
      return (...args) => {
        count('rows', `${label}.${['setAlarm', 'deleteAlarm', 'deleteAll'].includes(name) ? 'written' : 'other'}`)
        return target[name](...args)
      }
    },
  })
}
function countedState(ctx, label) {
  const storage = countedStorage(ctx.storage, label)
  return new Proxy(ctx, {
    get(target, name) {
      if (name === 'storage') return storage
      if (name === 'acceptWebSocket' && lab.plain) return socket => socket.accept()
      const value = target[name]
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

const env = real => new Proxy(real, {
  get(target, name) {
    if (name in lab.vars) return lab.vars[name] ?? undefined
    if (String(name).startsWith('RATE_')) {
      return {
        async limit({ key }) {
          const used = `${name} ${key}`
          count('limited', used)
          return { success: lab.counts.limited[used] <= (lab.rates[name] ?? Infinity) }
        },
      }
    }
    return target[name]
  },
})

function watched(Base, label, entrances) {
  class Watched extends Base {
    instance = crypto.randomUUID()
    constructor(ctx, real) {
      super(ctx, env(real))
      this.ctx = countedState(ctx, label)
    }
    whoAmI() { return this.instance }
    ring() { return this.alarm() }
  }
  for (const name of entrances) {
    Watched.prototype[name] = function (...args) {
      count('calls', `${label}.${name}`)
      return Base.prototype[name].apply(this, args)
    }
  }
  return Watched
}

export class Room extends watched(RealRoom, 'room', ['fetch', 'update', 'webSocketMessage', 'webSocketClose']) {
  update(directory) {
    if (lab.deaf) throw new Error('lab: deaf')
    return super.update(directory)
  }
}
export class Account extends watched(RealAccount, 'account', ['call', 'join', 'redeem', 'joined', 'open', 'lease', 'left', 'alarm']) {
  async open(...args) {
    const answer = super.open(...args)
    if (lab.hold > 0) {
      lab.hold--
      lab.held++
      const release = lab.releases
      while (lab.releases === release) await scheduler.wait(1)
    }
    return answer
  }
  left(report) {
    if (lab.lost) throw new Error('lab: lost')
    return super.left(report)
  }
  /** A service gone bad: it says that an entry has other keys, and tells everyone. */
  forge(id, keys) {
    const book = this.ctx.storage.kv.get('book')
    Object.assign(book.machines[id] ?? book.devices[id], keys)
    return this.changed(book)
  }
}
export class Login extends watched(RealLogin, 'login', ['start', 'page', 'finish', 'fetch', 'cancel', 'alarm', 'webSocketMessage', 'webSocketClose']) {}
export class Meter extends watched(RealMeter, 'meter', ['take', 'give']) {
  take(...args) {
    if (lab.meterless) throw new Error('lab: meterless')
    return super.take(...args)
  }
}
lab.releases = 0

const spaces = { room: 'ROOMS', account: 'ACCOUNTS', login: 'LOGINS', meter: 'METER' }

export default {
  async fetch(request, real, ctx) {
    const url = new URL(request.url)
    if (!url.pathname.startsWith('/lab/')) return worker.fetch(request, env(real), ctx)
    const body = request.method === 'POST' ? await request.json() : {}
    const object = () => real[spaces[body.space]].get(real[spaces[body.space]].idFromName(body.name))
    switch (url.pathname) {
      case '/lab/set':
        if (body.vars) Object.assign(lab.vars, body.vars)
        delete body.vars
        return Response.json(Object.assign(lab, body) && { now: lab.now ?? null, held: lab.held })
      case '/lab/evict':
        await unsafe.evictAllDurableObjects({ webSockets: 'hibernate' })
        return Response.json({})
      case '/lab/who': return Response.json(await object().whoAmI())
      case '/lab/forge': return Response.json(await object().forge(body.id, body.keys) ?? null)
      case '/lab/ring': return Response.json(await object().ring() ?? null)
      case '/lab/counts': {
        const counts = lab.counts
        if (body.reset) lab.counts = fresh()
        return Response.json(counts)
      }
    }
    return new Response(null, { status: 404 })
  },
}
