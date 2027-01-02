import assert from 'node:assert/strict'
import { test } from 'node:test'
import { framed, MINUTE, SECOND, Service } from './service.mjs'

/** A Mac with its link open, and a phone on the same account. */
async function pair(t, vars) {
  const service = await Service.start(t, vars)
  const mac = service.machine('mac'), phone = service.device('phone')
  await mac.signIn()
  await phone.redeem(await mac.invite())
  return { service, mac, phone, link: await mac.link() }
}
const text = message => message.toString()
const READY = { t: 'ready' }, WAITING = { t: 'waiting' }

test('bytes pass both ways unchanged, in order, each with its channel', async t => {
  const { mac, phone, link } = await pair(t)
  const one = await phone.dial(mac)
  assert.equal(one.raw.protocol, 'kybern.connect.v1')
  assert.deepEqual(await link.next(), { t: 'open', ch: 1, peer: { kind: 'device', id: phone.id } })
  assert.deepEqual(await one.next(), READY)
  const payload = Buffer.from(Array.from({ length: 256 }, (_, i) => i))
  await one.send(payload)
  assert.deepEqual(await link.next(), Buffer.concat([Buffer.from([0, 0, 0, 1]), payload]))
  await link.send(framed(1, payload))
  assert.deepEqual(await one.next(), payload)
  await link.send(framed(1, ''))
  assert.deepEqual(await one.next(), Buffer.alloc(0))
})

test('a peer that comes before its host waits, hears when it returns, and when it leaves again', async t => {
  const { service, mac, phone, link } = await pair(t)
  await link.close()
  const other = service.machine('server')
  await other.redeem(await mac.invite('machine'))
  const a = await phone.dial(mac), b = await other.dial(mac)
  assert.deepEqual([await a.next(), await b.next()], [WAITING, WAITING])
  await a.send(Buffer.from('nobody hears this'))

  const second = await mac.link()
  const opened = [await second.next(), await second.next()]
  assert.deepEqual(opened, [
    { t: 'open', ch: 1, peer: { kind: 'device', id: phone.id } }, { t: 'open', ch: 2, peer: { kind: 'machine', id: other.id } },
  ])
  assert.deepEqual([await a.next(), await b.next()], [READY, READY])
  await b.send(Buffer.from('from b'))
  assert.equal(text(await second.next()), '\0\0\0\x02from b')

  second.raw.terminate()
  assert.deepEqual([await a.next(), await b.next()], [WAITING, WAITING])
  await a.close()
  const third = await mac.link()
  assert.deepEqual(await third.next(), { t: 'open', ch: 2, peer: { kind: 'machine', id: other.id } }, 'who left while the host was away is not announced')
  assert.deepEqual(await b.next(), READY)
  await third.send(framed(2, 'hello b'))
  assert.equal(text(await b.next()), 'hello b')
})

test('a channel number never comes twice on one link', async t => {
  const { service, mac, phone, link } = await pair(t)
  const seen = []
  for (let i = 0; i < 4; i++) {
    const socket = await phone.dial(mac)
    const { t: type, ch } = await link.next()
    assert.equal(type, 'open')
    seen.push(ch)
    await socket.close()
    assert.deepEqual(await link.next(), { t: 'close', ch })
    await service.lab('evict')
  }
  assert.deepEqual(seen, [1, 2, 3, 4])
  await link.send(framed(1, 'to one that left'))
  const last = await phone.dial(mac)
  await last.next()
  await link.send(framed(5, 'still works'))
  assert.equal(text(await last.next()), 'still works')
})

test('a new link replaces the old one, and the same peers go on over it', async t => {
  const { mac, phone, link } = await pair(t)
  const peer = await phone.dial(mac)
  await peer.next()
  const second = await mac.link()
  assert.equal(await link.closed, 4001)
  assert.deepEqual((await second.next()).t, 'open')
  assert.deepEqual(await peer.next(), READY, 'and no "waiting" in between')
  await peer.send(Buffer.from('again'))
  assert.equal(text(await second.next()), '\0\0\0\x01again')
  assert.equal((await phone.directory()).machines[0].online, true, 'the end of the old link does not count as leaving')
})

test('of two links that race, the later one stays, whichever answer comes first', async t => {
  const { service, mac, phone, link } = await pair(t)
  await link.close()
  const [first, second] = [await mac.ticket(), await mac.ticket()]
  let fast
  const slow = await service.whileHeld(() => mac.enter(first), async () => {
    fast = await mac.enter(second)
    assert.equal((await fast.next()).t, 'directory')
  })
  assert.equal(await slow.closed, 4001)
  const peer = await phone.dial(mac)
  assert.deepEqual(await peer.next(), READY)
  assert.equal((await fast.next()).t, 'open')
  assert.equal((await phone.directory()).machines[0].online, true)
})

test('a directory that changes while a link connects is the one it gets, before any open', async t => {
  const { service, mac, phone, link } = await pair(t)
  await link.close()
  const other = service.device('other')
  await other.redeem(await mac.invite())
  const peer = await phone.dial(mac)
  await peer.next()
  const ticket = await mac.ticket()
  const entered = await service.whileHeld(() => mac.enter(ticket), () => phone.call('DELETE', `/v1/devices/${other.id}`))
  const first = await entered.next()
  assert.equal(first.t, 'directory')
  assert.deepEqual(first.directory.devices.map(({ id }) => id), [phone.id])
  assert.equal((await entered.next()).t, 'open')
})

test('who is removed while connecting does not get in', async t => {
  const { service, mac, phone } = await pair(t)
  for (const member of [phone, mac]) {
    const ticket = await member.ticket(member === phone ? mac : undefined)
    const entered = await service.whileHeld(() => member.enter(ticket), () => mac.call('DELETE', `/v1/${member.kind}s/${member.id}`))
    assert.equal(await entered.closed, 4003)
  }
})

test('a phone that lost its connection comes back in place of its old socket', async t => {
  const { mac, phone, link } = await pair(t)
  const old = await phone.dial(mac)
  await link.next()
  const fresh = await phone.dial(mac)
  assert.equal(await old.closed, 4001)
  assert.deepEqual([await link.next(), await link.next()], [{ t: 'close', ch: 1 }, { t: 'open', ch: 2, peer: { kind: 'device', id: phone.id } }])
  assert.deepEqual(await fresh.next(), READY)
})

test('a full room refuses the next peer and keeps the others', async t => {
  const { service, mac, phone } = await pair(t, { PEERS: 2 })
  const more = []
  for (let i = 0; i < 2; i++) await (more[i] = service.device(`phone ${i}`)).redeem(await mac.invite())
  const one = await phone.dial(mac), two = await more[0].dial(mac)
  assert.deepEqual([await one.next(), await two.next()], [READY, READY])
  assert.equal(await (await more[1].dial(mac)).closed, 4008)
  const again = await phone.dial(mac)
  assert.deepEqual(await again.next(), READY, 'one that is already in may come back')
})

test('the host ends a channel, with a code of its own', async t => {
  const { mac, phone, link } = await pair(t)
  for (const [code, heard] of [[4100, 4100], [undefined, 1000], [99, 1000]]) {
    const peer = await phone.dial(mac)
    const { ch } = await link.next()
    await link.send({ t: 'close', ch, code })
    assert.equal(await peer.closed, heard)
  }
  await link.send({ t: 'close', ch: 77 })
  await link.send({ t: 'from a newer daemon' })
  const peer = await phone.dial(mac)
  assert.equal((await link.next()).ch, 4, 'the host is not told about what it ended itself')
  assert.deepEqual(await peer.next(), READY)
})

test('messages that make no sense or are too big end their socket, and only that one', async t => {
  const { service, mac, phone, link } = await pair(t, { MESSAGE_BYTES: 1000 })
  const good = service.device('good')
  await good.redeem(await mac.invite())
  await link.next()
  const other = await good.dial(mac)
  await link.next()
  for (const bad of ['text', '{"t":"ready"}', Buffer.alloc(1001)]) {
    const peer = await phone.dial(mac)
    await link.next()
    await peer.send(bad)
    assert.equal(await peer.closed, 4007)
    assert.equal((await link.next()).t, 'close')
  }
  const peer = await phone.dial(mac)
  const { ch } = await link.next()
  await peer.next()
  await peer.send(Buffer.alloc(1000))
  assert.equal((await link.next()).length, 1004)
  await link.send(framed(ch, Buffer.alloc(1000)))
  assert.equal((await peer.next()).length, 1000)
  await other.next()
  for (const bad of ['{', 'null', Buffer.alloc(3), framed(ch, Buffer.alloc(1001)), `{"t":"x","y":"${'z'.repeat(5000)}"}`]) {
    const host = await mac.link()
    await host.next()
    assert.deepEqual(await peer.next(), READY)
    await host.send(bad)
    assert.equal(await host.closed, 4007)
    assert.deepEqual(await peer.next(), WAITING)
  }
})

test('a megabyte goes through in one message, and one byte more does not', async t => {
  const { mac, phone, link } = await pair(t)
  const peer = await phone.dial(mac)
  await link.next()
  await peer.next()
  const big = Buffer.alloc(1024 * 1024, 7)
  await peer.send(big)
  assert.deepEqual((await link.next()).subarray(4), big)
  await link.send(framed(1, big))
  assert.deepEqual(await peer.next(), big)
  await peer.send(Buffer.alloc(1024 * 1024 + 1))
  assert.equal(await peer.closed, 4007)
})

test('a ticket opens one socket, within a minute, and a made-up one wakes no object', async t => {
  const { service, mac, phone } = await pair(t)
  const ticket = await phone.ticket(mac)
  assert.equal(ticket.url, `${service.url.replace('http', 'ws')}/v1/relay`)
  const peer = await phone.enter(ticket)
  assert.deepEqual(await peer.next(), READY)
  await service.lab('evict')
  await assert.rejects(phone.enter(ticket), { status: 401, code: 'used' })
  await peer.close()
  await assert.rejects(phone.enter(ticket), { status: 401, code: 'used' })

  await service.set({ rates: { RATE_CALLER: 0 } })
  await service.counts(true)
  await assert.rejects(phone.enter(ticket), { code: 'rate_limited' })
  assert.deepEqual((await service.counts()).calls, {}, 'a loop of one ticket stops waking the room')
  await service.set({ rates: {} })

  const late = await phone.ticket(mac)
  await service.wait(60 * SECOND)
  await service.counts(true)
  await assert.rejects(phone.enter(late), { status: 401, code: 'expired' })
  const [payload, mac_] = (await phone.ticket(mac)).ticket.split('.')
  const changed = JSON.parse(Buffer.from(payload, 'base64url'))
  const forged = Buffer.from(JSON.stringify({ ...changed, r: 'link', i: mac.id, k: 'machine' })).toString('base64url')
  for (const ticket of ['x', '.', `${forged}.${mac_}`, `${payload}.${mac_.slice(1)}`, `${payload}.`, `${payload}.${mac_}.x`]) {
    await assert.rejects(phone.enter({ ticket }), { status: 401, code: 'unauthorized' })
  }
  await assert.rejects(service.connect('/v1/relay', ['kybern.connect.v1']), { status: 401 })
  assert.equal((await service.request('GET', '/v1/relay')).code, 'bad_request')
  const { calls } = await service.counts()
  assert.equal(calls['room.fetch'], undefined)
  assert.equal(calls['account.open'], undefined)
  await service.wait(MINUTE)
  assert.deepEqual(await (await phone.dial(mac)).next(), READY)
})

test('tickets lead only to machines of the account', async t => {
  const { service, mac, phone } = await pair(t)
  const stranger = service.machine('stranger', mac.id)
  await stranger.signIn({ id: 2002, login: 'other' })
  const link = await stranger.link()
  assert.equal((await phone.call('POST', '/v1/tickets', { host: 'nobody' })).code, 'not_found')
  assert.equal((await phone.call('POST', '/v1/tickets', { host: phone.id })).code, 'bad_request')
  assert.equal((await phone.call('POST', '/v1/tickets', { link: true })).code, 'bad_request', 'a device is no host')
  // The same machine id on two accounts is two rooms.
  const peer = await phone.dial(mac)
  assert.deepEqual(await peer.next(), READY)
  const own = service.device()
  await own.redeem(await stranger.invite())
  await link.next()
  await own.dial(stranger)
  assert.deepEqual((await link.next()).peer.id, own.id)
})

test('the relay can be switched off at once', async t => {
  const { service, mac, phone, link } = await pair(t)
  const peer = await phone.dial(mac)
  const ticket = await phone.ticket(mac)
  await service.set({ vars: { RELAY: 'off' } })
  await service.counts(true)
  assert.equal(await (await phone.enter(ticket)).closed, 4006)
  assert.equal((await phone.call('POST', '/v1/tickets', { host: mac.id })).code, 'relay_off')
  assert.equal((await service.request('GET', '/v1/meta')).body.relay, false)
  assert.deepEqual((await service.counts()).calls, {})
  await peer.send(Buffer.from('x'))
  assert.deepEqual([await peer.closed, await link.closed], [4006, 4006])
})
