import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HOUR, MINUTE, SECOND, Service } from './service.mjs'

test('a signed call has to come from a key of the account, fresh, and for exactly this request', async t => {
  const service = await Service.start(t)
  const mac = service.machine()
  await mac.signIn()
  const codeOf = async (...args) => (await mac.call('GET', '/v1/directory', undefined, ...args)).code
  assert.equal(await codeOf(), undefined)
  assert.equal(await codeOf({ at: service.now - 60 * SECOND }), undefined)
  assert.equal(await codeOf({ at: service.now - 61 * SECOND }), 'expired')
  assert.equal(await codeOf({ at: service.now + 62 * SECOND }), 'expired')
  assert.equal(await codeOf({ account: '999' }), 'unauthorized')
  assert.equal(await codeOf({ id: 'nobody' }), 'unauthorized')

  const stranger = service.machine('stranger', mac.id)
  stranger.account = mac.account
  assert.equal((await stranger.call('GET', '/v1/directory')).code, 'unauthorized')

  const authorization = mac.authorization('GET', '/v1/directory')
  const reuse = (method, path, body) => service.request(method, path, { body, headers: { authorization } })
  assert.equal((await reuse('GET', '/v1/directory?x=1')).code, 'unauthorized')
  assert.equal((await reuse('DELETE', '/v1/account')).code, 'unauthorized')
  assert.equal(await codeOf({ origin: 'https://another.example' }), 'unauthorized', 'a signature for another service')
  const renaming = mac.authorization('PATCH', '/v1/self', '{"name":"a"}')
  assert.equal((await service.request('PATCH', '/v1/self', { body: '{"name":"b"}', headers: { authorization: renaming } })).code, 'unauthorized')

  await service.counts(true)
  for (const authorization of [undefined, 'Bearer x', 'Kybern1 a.b.c.d', `Kybern1 1001.${mac.id}.1.${'A'.repeat(86)}`]) {
    assert.equal((await service.request('GET', '/v1/directory', { headers: authorization && { authorization } })).status, 401)
  }
  assert.equal((await mac.call('GET', '/v1/nothing')).code, 'not_found')
  assert.equal((await mac.call('POST', '/v1/tickets', { host: 'a b' })).code, 'bad_request')
  assert.equal((await mac.call('POST', '/v1/tickets', { host: mac.id, link: true })).code, 'bad_request')
  assert.equal((await mac.call('POST', '/v1/invites', { for: 'cat' })).code, 'bad_request')
  assert.deepEqual((await service.counts()).calls, {}, 'malformed calls wake no object')
})

test('an invite works once, for five minutes, and for what it was made for', async t => {
  const service = await Service.start(t)
  const mac = service.machine()
  await mac.signIn()
  const invite = await mac.invite()
  assert.ok(invite.length < 60, 'short enough for a QR code')
  const phone = service.device()
  const joined = await phone.redeem(invite)
  assert.equal(joined.status, 200)
  assert.deepEqual(joined.body.directory.devices.map(({ id }) => id), [phone.id])
  assert.equal((await service.device().redeem(invite)).code, 'used')

  const second = await mac.invite()
  assert.equal((await service.machine().redeem(second)).code, 'bad_request')
  assert.equal((await service.device('other', phone.id).redeem(second)).code, 'id_taken')
  await service.wait(5 * MINUTE)
  assert.equal((await service.device().redeem(second)).code, 'expired')

  const third = await mac.invite()
  await service.counts(true)
  const forged = third.slice(0, 20) + (third[20] === 'A' ? 'B' : 'A') + third.slice(21)
  for (const wrong of [forged, 'x', '', `${third}A`]) assert.equal((await service.device().redeem(wrong)).code, 'bad_request')
  assert.deepEqual((await service.counts()).calls, {})
  assert.equal((await service.device().redeem(third)).status, 200, 'a wrong try does not spend the real one')

  assert.equal((await phone.call('POST', '/v1/invites', { for: 'device' })).code, 'unauthorized', 'devices invite nobody')
  const other = service.machine('other')
  await other.redeem(await mac.invite('machine'))
  const left = await other.invite()
  await mac.call('DELETE', `/v1/machines/${other.id}`)
  assert.equal((await service.device().redeem(left)).code, 'used', 'a removed machine’s invites go with it')
})

test('the directory says who is there, who is online and since when', async t => {
  const service = await Service.start(t)
  const mac = service.machine('mac-mini'), phone = service.device('Pixel 9')
  await mac.signIn()
  await service.wait(HOUR)
  await phone.redeem(await mac.invite())
  const link = await mac.link()
  await service.wait(HOUR)
  const seen = await phone.directory()
  const { added_at, last_active_at, online } = seen.machines[0]
  assert.deepEqual([Date.parse(added_at), Date.parse(last_active_at), online], [service.now - 2 * HOUR, service.now, true])
  assert.equal(Date.parse(seen.devices[0].last_active_at), service.now - HOUR)
  assert.deepEqual(link.directory.machines[0], { ...seen.machines[0], last_active_at: link.directory.machines[0].last_active_at })

  await link.close()
  // The room reports in its own time; a phone that asks for the host is the way to see it without waiting.
  const waiting = await phone.dial(mac)
  assert.deepEqual(await waiting.next(), { t: 'waiting' })
  while ((await phone.directory()).machines[0].online);
  const left = service.now
  await service.wait(HOUR)
  assert.equal(Date.parse((await phone.directory()).machines[0].last_active_at), left)
})

test('a new name reaches every linked machine, and each directory is newer than the last', async t => {
  const service = await Service.start(t)
  const mac = service.machine('mac-mini'), phone = service.device('Pixel 9')
  await mac.signIn()
  const link = await mac.link()
  await phone.redeem(await mac.invite())
  const joined = await link.next()
  assert.equal(joined.t, 'directory')
  assert.deepEqual(joined.directory.devices.map(({ name }) => name), ['Pixel 9'])
  assert.ok(joined.directory.revision > link.directory.revision)
  assert.equal((await phone.call('PATCH', '/v1/self', { name: ' Ana’s\n phone ' })).status, 200)
  const renamed = await link.next()
  assert.deepEqual(renamed.directory.devices.map(({ name }) => name), ['Ana’s phone'])
  assert.ok(renamed.directory.revision > joined.directory.revision)
  assert.equal((await phone.call('PATCH', '/v1/self', { name: '\n' })).code, 'bad_request')
})

test('ten machines and thirty-two devices, and the same one may come back', async t => {
  const service = await Service.start(t, { MACHINES: 2, DEVICES: 1 })
  const mac = service.machine('one'), two = service.machine('two')
  await mac.signIn()
  await two.redeem(await mac.invite('machine'))
  assert.equal((await service.machine('three').signIn()).code, 'too_many_machines')
  assert.equal((await service.machine('three').signInByLink()).code, 'too_many_machines')
  assert.equal((await two.signIn()).status, 200)
  const phone = service.device()
  const invite = await mac.invite()
  await phone.redeem(invite)
  const another = await mac.invite()
  assert.equal((await service.device().redeem(another)).code, 'too_many_devices')
  await mac.call('DELETE', `/v1/devices/${phone.id}`)
  assert.equal((await service.device().redeem(another)).status, 200, 'the refused invite was not spent')
  // A machine and a device share the ids of an account, because a signed call names only the id.
  assert.equal((await service.machine('x', two.id).signIn()).code, 'id_taken')
  const same = service.device('x', two.id)
  assert.equal((await same.signIn()).code, 'id_taken')
  assert.deepEqual((await service.request('GET', '/v1/meta')).body, {
    version: 1, relay: true, sign_up: true,
    limits: { machines: 2, devices: 1, messages_per_day: 100_000, message_bytes: 1_048_576, peers: 16 },
  })
})

test('a removed device loses its sockets, its tickets and its calls at once', async t => {
  const service = await Service.start(t)
  const mac = service.machine('mac'), server = service.machine('server'), phone = service.device()
  await mac.signIn()
  await server.redeem(await mac.invite('machine'))
  await phone.redeem(await mac.invite())
  const link = await mac.link()
  const open = await phone.dial(mac)
  const waiting = await phone.dial(server)
  assert.deepEqual([await open.next(), await waiting.next()], [{ t: 'ready' }, { t: 'waiting' }])
  const { ch } = await link.next()
  const ticket = await phone.ticket(mac)

  assert.equal((await server.call('DELETE', `/v1/devices/${phone.id}`)).status, 200)
  assert.deepEqual([await open.closed, await waiting.closed], [4003, 4003], 'also in the room of a host that is away')
  const told = [await link.next(), await link.next()]
  assert.deepEqual(told[0], { t: 'close', ch })
  assert.deepEqual(told[1].directory.devices, [])
  assert.equal(await (await phone.enter(ticket)).closed, 4003)
  assert.equal((await phone.call('GET', '/v1/directory')).code, 'unauthorized')
  assert.equal((await server.call('DELETE', `/v1/devices/${phone.id}`)).code, 'not_found')
})

test('a machine that leaves: its link ends, its peers may ask again and learn that it is gone', async t => {
  const service = await Service.start(t)
  const mac = service.machine('mac'), server = service.machine('server'), phone = service.device()
  await mac.signIn()
  await server.redeem(await mac.invite('machine'))
  await phone.redeem(await mac.invite())
  const link = await server.link(), dialed = await phone.dial(server), other = await mac.link()
  await dialed.next()
  await server.call('DELETE', `/v1/machines/${server.id}`)
  assert.equal(await link.closed, 4003)
  assert.equal(await dialed.closed, 1001, 'not 4003, which would tell the phone that it was removed itself')
  assert.equal((await phone.call('POST', '/v1/tickets', { host: server.id })).code, 'not_found')
  assert.deepEqual((await other.next()).directory.machines.map(({ name }) => name), ['mac'])
})

test('a room that could not be told is told later', async t => {
  const service = await Service.start(t)
  const mac = service.machine(), phone = service.device()
  await mac.signIn()
  await phone.redeem(await mac.invite())
  const link = await mac.link()
  const dialed = await phone.dial(mac)
  await dialed.next()
  await link.next()
  await service.set({ deaf: true })
  assert.equal((await mac.call('DELETE', `/v1/devices/${phone.id}`)).status, 200)
  await service.ring('account', mac.account)
  await service.set({ deaf: false })
  await service.ring('account', mac.account)
  assert.equal(await dialed.closed, 4003)
  assert.equal((await link.next()).t, 'close')
  assert.deepEqual((await link.next()).directory.devices, [])
  await service.counts(true)
  await service.ring('account', mac.account)
  assert.equal((await service.counts()).calls['room.update'], undefined, 'and then no more')
})

test('deleting the account closes everything and leaves nothing about it stored', async t => {
  const service = await Service.start(t)
  const mac = service.machine('My very own Mac'), phone = service.device('My very own Pixel')
  await mac.signIn()
  await phone.redeem(await mac.invite())
  const link = await mac.link()
  const dialed = await phone.dial(mac)
  await dialed.next()
  await dialed.send(Buffer.from('hello'))
  await link.next()
  await link.next()
  const waiting = [mac.id, phone.id, mac.signingKey, phone.signingKey, 'My very own', 'mona']
  await service.lab('evict')
  assert.ok(service.storedRows('Account') > 0)
  for (const text of waiting) assert.ok(service.stored().includes(text), `${text} is stored before`)
  const early = await service.machine('late').byLink()

  assert.equal((await phone.call('DELETE', '/v1/account')).status, 200)
  assert.deepEqual([await link.closed, await dialed.closed], [4003, 4003])
  assert.equal((await mac.call('GET', '/v1/directory')).code, 'unauthorized')
  await assert.rejects(mac.link())
  // A sign-in by link knows its account until it is over.
  assert.equal((await early.finish()).code, 'expired', 'a code from before the account was deleted makes no new one')
  await service.ring('login', early.login.login_id)
  await service.lab('evict')
  const kept = service.stored()
  for (const text of waiting) assert.equal(kept.includes(text), false, `${text} is gone`)
  // How much of the day was used stays until midnight (limits.test.mjs).
  assert.deepEqual(['Account', 'Login', 'Room'].map(service.storedRows, service), [2, 0, 0])

  // The same person may start again, and what the daemons kept from before counts as older.
  await service.wait(SECOND)
  const { body: again } = await mac.signIn()
  assert.ok(again.directory.revision > link.directory.revision)
  assert.deepEqual(again.directory.devices, [])
})

test('deleting works when a room cannot hear it: names and keys go at once, the room hears it later', async t => {
  const service = await Service.start(t)
  const mac = service.machine('My very own Mac')
  await mac.signIn()
  const link = await mac.link()
  await service.set({ deaf: true })
  assert.equal((await mac.call('DELETE', '/v1/account')).status, 200)
  await service.lab('evict')
  for (const text of ['My very own Mac', 'mona', mac.signingKey]) assert.equal(service.stored().includes(text), false)
  await service.set({ deaf: false })
  await service.ring('account', mac.account)
  assert.equal(await link.closed, 4003)
  await service.lab('evict')
  assert.equal(service.storedRows('Account'), 2, 'the day’s counts')
})
