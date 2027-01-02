import assert from 'node:assert/strict'
import { test } from 'node:test'
import { framed, Service } from './service.mjs'

const total = counts => Object.values(counts).reduce((sum, n) => sum + n, 0)
const only = (counts, prefix) => Object.fromEntries(Object.entries(counts).filter(([name]) => name.startsWith(prefix)))

/** What Cloudflare counts as requests: every call to an object, with twenty socket messages as one. */
const requests = ({ calls }) => {
  const { 'room.webSocketMessage': messages = 0, 'room.webSocketClose': closes = 0, 'login.webSocketClose': ends = 0, ...others } = calls
  return total(others) + (messages + closes + ends) / 20
}
const written = ({ rows }) => total(Object.fromEntries(Object.entries(rows).filter(([name]) => name.endsWith('.written'))))

test('what a sign-in, a connection and a thousand messages cost', async t => {
  const service = await Service.start(t)
  const mac = service.machine(), phone = service.device()
  /** Waits until every call between objects that `of` counts has ended. */
  const settled = async (of, n) => {
    let counts
    do counts = await service.counts()
    while ((counts.calls[of] ?? 0) < n)
    return service.counts(true)
  }
  const report = (what, counts) => t.diagnostic(`${what}: ${requests(counts).toFixed(2)} requests, ${written(counts)} rows written, ${JSON.stringify(counts.calls)} ${JSON.stringify(counts.rows)}`)

  await service.counts(true)
  await mac.signIn()
  let counts = await service.counts(true)
  report('sign-in of the first machine', counts)
  assert.ok(requests(counts) <= 7 && written(counts) <= 9)

  await phone.redeem(await mac.invite())
  counts = await service.counts(true)
  report('a phone by code', counts)
  assert.ok(requests(counts) <= 3 && written(counts) <= 7)

  const link = await mac.link()
  counts = await service.counts(true)
  report('a link', counts)
  assert.deepEqual(counts.calls, { 'account.call': 1, 'room.fetch': 1, 'account.open': 1 })
  assert.equal(written(counts), 1)

  const peer = await phone.dial(mac)
  await peer.next()
  await link.next()
  await peer.send(Buffer.from('hello'))
  await link.next()
  await peer.close()
  await link.next()
  counts = await settled('account.left', 1)
  report('a connection of a phone, opened, used and closed', counts)
  assert.deepEqual(only(counts.calls, 'account'), { 'account.call': 1, 'account.open': 1, 'account.lease': 1, 'account.left': 1 })
  assert.ok(requests(counts) <= 6.2 && written(counts) <= 4)

  const again = await phone.dial(mac)
  await again.next()
  await link.next()
  await link.send(framed(2, 'x'))
  await again.next()
  await service.counts(true)
  for (let i = 0; i < 3000; i++) again.raw.send(Buffer.from('x'))
  for (let i = 0; i < 3000; i++) await link.next()
  counts = await service.counts(true)
  report('3,000 messages', counts)
  assert.equal(counts.calls['room.webSocketMessage'], 3000)
  assert.ok(counts.calls['account.lease'] <= 4 && counts.calls['meter.take'] <= 4, 'one lease per thousand')
  assert.deepEqual(only(counts.rows, 'room'), {})
})

test('a room never touches storage, whatever happens in it', async t => {
  const service = await Service.start(t, { LEASE: 5, PEERS: 2 })
  const mac = service.machine(), phone = service.device(), other = service.device('other')
  await mac.signIn()
  await phone.redeem(await mac.invite())
  await other.redeem(await mac.invite())
  const waiting = await phone.dial(mac)
  await waiting.next()
  const link = await mac.link()
  await link.next()
  await waiting.next()
  await waiting.send('p')
  assert.equal(await waiting.next(), 'q')
  for (let i = 0; i < 30; i++) {
    await waiting.send(Buffer.from('x'))
    await link.next()
    await link.send(framed(1, 'y'))
    await waiting.next()
  }
  await (await mac.link()).next()
  await other.dial(mac)
  await mac.call('PATCH', '/v1/self', { name: 'new' })
  await mac.call('DELETE', `/v1/devices/${phone.id}`)
  await waiting.closed
  const { rows, calls } = await service.counts()
  assert.ok(calls['room.webSocketMessage'] >= 60)
  assert.ok(rows['account.read'] > 0 && rows['meter.written'] > 0, 'the counter counts')
  assert.deepEqual(only(rows, 'room'), {})
  await service.lab('evict')
  assert.equal(service.storedRows('Room'), 0)
  assert.ok(service.storedRows('Account') > 0)
})

test('keep-alives and idling call nothing, and nobody is called without need', async t => {
  const service = await Service.start(t)
  const mac = service.machine(), phone = service.device()
  await mac.signIn()
  await phone.redeem(await mac.invite())
  const link = await mac.link(), peer = await phone.dial(mac)
  await peer.next()
  await service.counts(true)
  for (let i = 0; i < 50; i++) {
    await link.ping()
    await peer.ping()
    peer.raw.send('p')
    assert.equal(await peer.next(), 'q')
  }
  assert.deepEqual(await service.counts(), { rows: {}, calls: {}, limited: {} })
})
