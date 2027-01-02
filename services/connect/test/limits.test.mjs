import assert from 'node:assert/strict'
import { test } from 'node:test'
import { framed, HOUR, NOON, SECOND, Service } from './service.mjs'

async function pair(t, vars, user) {
  const service = t instanceof Service ? t : await Service.start(t, vars)
  const mac = service.machine('mac'), phone = service.device('phone')
  await mac.signIn(user)
  await phone.redeem(await mac.invite())
  return { service, mac, phone }
}
/** Sends until the socket ends or `most` arrived, and says how many did. The host's word that the peer left is taken too. */
async function pour(from, to, most) {
  for (let i = 0; i < most; i++) {
    await from.send(Buffer.from(String(i)))
    const arrived = await Promise.race([to.next(), from.closed])
    if (!Buffer.isBuffer(arrived)) return { arrived: i, code: await from.closed }
    assert.equal(arrived.subarray(-String(i).length).toString(), String(i))
  }
  return { arrived: most }
}
const MIDNIGHT = NOON + 12 * HOUR

test('a person’s day ends at its limit, for everyone in the room, and starts again at midnight', async t => {
  const { service, mac, phone } = await pair(t, { ACCOUNT_MESSAGES: 30, LEASE: 10 })
  const link = await mac.link()
  const peer = await phone.dial(mac)
  await link.next()
  await peer.next()
  assert.deepEqual(await pour(peer, link, 50), { arrived: 30, code: 4004 })
  assert.equal((await phone.call('POST', '/v1/tickets', { host: mac.id })).code, 'person_limit')

  // The link still sleeps; its first message ends it as well, and peers hear why.
  await service.set({ vars: { ACCOUNT_MESSAGES: 31 } })
  const second = await phone.dial(mac)
  const { ch } = await link.next()
  await second.next()
  await second.send(Buffer.from('last'))
  await link.next()
  await link.send(framed(ch, 'too much'))
  assert.deepEqual([await second.closed, await link.closed], [4004, 4004])

  await service.at(MIDNIGHT)
  await mac.link()
  assert.deepEqual(await (await phone.dial(mac)).next(), { t: 'ready' })
})

test('deleting the account and signing up again doesn’t start the day anew', async t => {
  const vars = { ACCOUNT_MESSAGES: 20, LEASE: 10 }
  const { service, mac, phone } = await pair(t, vars)
  const link = await mac.link(), peer = await phone.dial(mac)
  await link.next()
  await peer.next()
  assert.deepEqual(await pour(peer, link, 50), { arrived: 20, code: 4004 })
  await link.close()
  await mac.call('DELETE', '/v1/account')
  await service.wait(SECOND)
  const again = await pair(service)
  assert.equal((await again.phone.call('POST', '/v1/tickets', { host: again.mac.id })).code, 'person_limit')

  // Two counts are all that is kept of a deleted account, and they go at midnight.
  await again.mac.call('DELETE', '/v1/account')
  await service.at(MIDNIGHT)
  await service.ring('account', again.mac.account)
  await service.lab('evict')
  assert.equal(service.storedRows('Account'), 0)
})

test('the whole service’s day ends at its limit, for other people too', async t => {
  const { service, mac, phone } = await pair(t, { SERVICE_MESSAGES: 20, LEASE: 10 })
  const other = await pair(service, {}, { id: 2002, login: 'other' })
  const link = await mac.link(), peer = await phone.dial(mac)
  await link.next()
  await peer.next()
  assert.deepEqual(await pour(peer, link, 50), { arrived: 20, code: 4005 })
  const theirs = await other.mac.link(), they = await other.phone.dial(other.mac)
  await theirs.next()
  await they.next()
  assert.deepEqual(await pour(they, theirs, 50), { arrived: 0, code: 4005 })
  assert.equal((await other.phone.call('POST', '/v1/tickets', { host: other.mac.id })).code, 'service_limit')
  await service.at(MIDNIGHT)
  assert.deepEqual(await (await other.phone.dial(other.mac)).next(), { t: 'ready' })
})

test('messages nobody used go back when a socket closes', async t => {
  const { service, mac, phone } = await pair(t, { ACCOUNT_MESSAGES: 20, SERVICE_MESSAGES: 20, LEASE: 10 })
  const link = await mac.link()
  let arrived = 0
  for (let i = 0; i < 18; i++) {
    const peer = await phone.dial(mac)
    await link.next()
    await peer.next()
    arrived += (await pour(peer, link, 1)).arrived
    await peer.close()
    await link.next()
    while ((await service.counts()).calls['account.left'] !== i + 1);
  }
  assert.equal(arrived, 18)
})

test('what gets lost stays counted: the service stops early and never runs over', async t => {
  const { service, mac, phone } = await pair(t, { ACCOUNT_MESSAGES: 1000, SERVICE_MESSAGES: 60, LEASE: 10 })
  const link = await mac.link()
  await service.set({ lost: true })
  let arrived = 0, code
  while (code === undefined) {
    const peer = await phone.dial(mac)
    const first = await Promise.race([peer.next(), peer.closed])
    if (typeof first === 'number') code = first
    else {
      await link.next()
      const poured = await pour(peer, link, 3)
      arrived += poured.arrived
      code = poured.code
      if (code === undefined) {
        await peer.close()
        await link.next()
      }
    }
  }
  assert.equal(code, 4005)
  assert.equal(arrived, 18, 'six leases of ten, three used of each')
})

test('a lease ends with its day, so yesterday’s rest is not spent on top of today', async t => {
  const { service, mac, phone } = await pair(t, { ACCOUNT_MESSAGES: 20, LEASE: 10 })
  const link = await mac.link(), peer = await phone.dial(mac)
  await link.next()
  await peer.next()
  assert.deepEqual(await pour(peer, link, 1), { arrived: 1 })
  await service.at(MIDNIGHT)
  assert.deepEqual(await pour(peer, link, 50), { arrived: 20, code: 4004 })
})

test('a lease that comes back after midnight adds nothing to the new day', async t => {
  const { service, mac, phone } = await pair(t, { SERVICE_MESSAGES: 20, LEASE: 10 })
  const link = await mac.link(), early = await phone.dial(mac)
  await link.next()
  await early.next()
  await pour(early, link, 1)
  await service.at(MIDNIGHT)
  await early.close()
  await link.next()
  const peer = await phone.dial(mac)
  await link.next()
  await peer.next()
  assert.deepEqual(await pour(peer, link, 50), { arrived: 20, code: 4005 })
})

test('many messages at once keep their order across leases, from both sides', async t => {
  const { mac, phone } = await pair(t, { LEASE: 7 })
  const link = await mac.link(), peer = await phone.dial(mac)
  await link.next()
  await peer.next()
  const many = 300
  for (let i = 0; i < many; i++) {
    peer.raw.send(Buffer.from(String(i)))
    link.raw.send(framed(1, String(i)))
  }
  for (let i = 0; i < many; i++) {
    assert.equal((await link.next()).subarray(4).toString(), String(i))
    assert.equal((await peer.next()).toString(), String(i))
  }
})

test('sockets that spend at the same moment share the limit exactly', async t => {
  const { service, mac, phone } = await pair(t, { ACCOUNT_MESSAGES: 100, LEASE: 10 })
  const hosts = [mac, service.machine('two'), service.machine('three')]
  for (const host of hosts.slice(1)) await host.redeem(await mac.invite('machine'))
  const links = await Promise.all(hosts.map(host => host.link()))
  const peers = []
  for (const [i, host] of hosts.entries()) {
    peers.push(await phone.dial(host))
    while ((await links[i].next()).t !== 'open');
  }
  for (let i = 0; i < 100; i++) for (const peer of peers) peer.raw.send(Buffer.from('x'))
  await Promise.all(peers.map(peer => peer.closed))
  const arrived = await Promise.all(links.map(async link => {
    let n = 0
    while (Buffer.isBuffer(await link.next())) n++
    return n
  }))
  assert.equal(arrived.reduce((a, b) => a + b), 100)
})

test('an account that connects without end stops for the day', async t => {
  const { service, mac, phone } = await pair(t, { ACCOUNT_CONNECTIONS: 3 })
  await mac.link()
  const last = await phone.ticket(mac)
  for (let i = 0; i < 2; i++) assert.deepEqual(await (await phone.dial(mac)).next(), { t: 'ready' })
  assert.equal((await phone.call('POST', '/v1/tickets', { host: mac.id })).code, 'person_limit')
  assert.equal(await (await phone.enter(last)).closed, 4004)
  await service.at(MIDNIGHT)
  assert.deepEqual(await (await phone.dial(mac)).next(), { t: 'ready' })
})

test('when the total cannot be asked, the socket closes for now and not for the day', async t => {
  const { service, mac, phone } = await pair(t)
  const link = await mac.link(), peer = await phone.dial(mac)
  await link.next()
  await service.set({ meterless: true })
  await peer.send(Buffer.from('x'))
  assert.equal(await peer.closed, 1013)
  assert.equal((await link.next()).t, 'close')
  await service.set({ meterless: false })
  const again = await phone.dial(mac)
  await again.next()
  await link.next()
  assert.deepEqual(await pour(again, link, 1), { arrived: 1 })
})
