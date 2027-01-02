import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Browser, heading, MINUTE, Service } from './service.mjs'

const marks = ({ machines, devices }) => Object.fromEntries([...machines, ...devices].map(({ name, unconfirmed }) => [name, !!unconfirmed]))
const decide = (by, { id }, code, allow = true) => by.call('POST', `/v1/waiting/${id}`, { code, allow })

test('by link, whoever started it is told who signed in, and nothing is added before they say yes', async t => {
  const service = await Service.start(t)
  const server = service.machine('server')
  const { login, socket, page, said, finish } = await server.byLink()
  assert.equal(heading(page), 'Now go back to server')
  assert.match(page.html, /Nothing is added before you answer/)
  assert.deepEqual([said.t, said.account], ['signed_in', { id: '1001', login: 'mona' }])
  await service.lab('evict')
  assert.equal(service.storedRows('Account'), 0)

  // It is told again after its socket was lost. Nobody else can answer in the browser any more.
  assert.deepEqual(await (await server.waitLogin(login)).next(), said)
  const late = await new Browser(service).approve(login.url, { id: 666, login: 'stranger' })
  assert.equal(heading(late), 'This sign-in is finished')
  assert.equal(socket.inbox.length, 0)

  const done = await finish()
  assert.deepEqual([done.status, marks(done.body.directory)], [200, { server: true }], 'nobody could allow it, and that is remembered')
  assert.equal((await finish()).status, 200)
})

test('a no ends it, and what was told is forgotten', async t => {
  const service = await Service.start(t)
  const server = service.machine('server')
  const { login, socket } = await server.byLink()
  assert.equal((await server.cancel(login)).status, 200)
  assert.deepEqual(await socket.next(), { t: 'failed', code: 'expired' })
  assert.equal(await socket.closed, 1000)
  await service.lab('evict')
  assert.deepEqual(['Account', 'Login'].map(service.storedRows, service), [0, 0])
})

test('a phone can not sign in by link, whatever it says it is', async t => {
  const service = await Service.start(t)
  const phone = service.device('server')
  const { said, login } = await phone.byLink()
  assert.equal((await phone.finish(login, said.code)).code, 'bad_request')
  const { back } = await new Browser(service).approve((await phone.startLogin()).url)
  assert.equal(back.pathname, '/c/back')
})

test('the next computer by link waits until one of the account allows it', async t => {
  const service = await Service.start(t)
  const mac = service.machine('mac'), server = service.machine('server'), phone = service.device()
  await mac.signIn()
  await phone.signIn()
  const link = await mac.link()
  const { socket, finish } = await server.byLink()
  const asked = await finish()
  assert.equal(asked.status, 202)
  assert.deepEqual(Object.keys(asked.body).sort(), ['code', 'expires_at', 'machines', 'waiting'], 'all it hears of the account')
  assert.deepEqual([asked.body.waiting, asked.body.machines], [true, ['mac']])
  assert.match(asked.body.code, /^\d{4}$/)

  const { directory } = await link.next()
  const [waiting, ...more] = directory.waiting
  assert.deepEqual([waiting.id, waiting.name, waiting.code, waiting.signing_key, more.length], [server.id, 'server', asked.body.code, server.signingKey, 0])
  assert.deepEqual(directory.machines.map(({ name }) => name), ['mac'])
  assert.equal((await phone.directory()).waiting, undefined, 'a phone can not allow it, so it hears nothing')
  assert.deepEqual((await mac.directory()).waiting, directory.waiting)
  assert.deepEqual((await (await mac.ticket()).directory).waiting, directory.waiting)

  // It is nobody yet.
  server.account = mac.account
  for (const [method, path, body] of [['GET', '/v1/directory'], ['POST', '/v1/tickets', { host: mac.id }], ['POST', '/v1/invites', { for: 'machine' }], ['POST', `/v1/waiting/${server.id}`, { allow: true, code: waiting.code }]]) {
    assert.equal((await server.call(method, path, body)).code, 'unauthorized', path)
  }
  assert.equal((await finish()).body.code, asked.body.code, 'asking again changes nothing')
  assert.equal((await decide(phone, server, waiting.code)).code, 'unauthorized')
  assert.equal((await decide(mac, server, '12345')).code, 'not_found')
  assert.equal((await mac.call('POST', `/v1/waiting/${server.id}`, { code: waiting.code })).code, 'bad_request')

  assert.equal((await decide(mac, server, waiting.code)).status, 200)
  assert.deepEqual(await socket.next(), { t: 'decided' })
  assert.equal((await link.next()).directory.waiting, undefined)
  const done = await finish()
  assert.deepEqual([done.status, marks(done.body.directory)], [200, { mac: false, server: false, 'Pixel 9': false }])
  assert.deepEqual((await link.next()).directory.machines.map(({ name }) => name), ['mac', 'server'])
  assert.equal((await decide(mac, server, waiting.code)).code, 'not_found')
})

test('refused, or ten minutes over: nothing is added', async t => {
  const service = await Service.start(t)
  const mac = service.machine('mac'), server = service.machine('server'), slow = service.machine('slow')
  await mac.signIn()
  const first = await server.byLink()
  const { body: { code } } = await first.finish()
  assert.equal((await decide(mac, server, code, false)).status, 200)
  assert.deepEqual(await first.socket.next(), { t: 'decided' })
  assert.equal((await first.finish()).code, 'refused')
  assert.equal((await decide(mac, server, code)).code, 'not_found', 'a no stays one')
  assert.equal((await first.finish()).code, 'refused')

  const second = await slow.byLink()
  // It may take its time for the yes, and has all ten minutes after it.
  await service.wait(9 * MINUTE)
  const asked = await second.finish()
  await service.wait(10 * MINUTE - 1)
  assert.equal((await second.finish()).status, 202)
  await service.wait(1)
  assert.equal((await second.finish()).code, 'expired')
  assert.equal((await decide(mac, slow, asked.body.code)).code, 'not_found')
  const { machines, waiting } = await mac.directory()
  assert.deepEqual([machines.length, waiting], [1, undefined])

  const third = await service.machine('third').byLink()
  await service.wait(10 * MINUTE)
  assert.equal((await third.finish()).code, 'expired', 'a yes that comes too late asks nobody')
})

test('giving up takes the question off every computer', async t => {
  const service = await Service.start(t)
  const mac = service.machine('mac'), server = service.machine('server')
  await mac.signIn()
  const link = await mac.link()
  const { login, finish } = await server.byLink()
  await finish()
  assert.equal((await link.next()).directory.waiting.length, 1)
  await server.cancel(login)
  assert.equal((await link.next()).directory.waiting, undefined)
  assert.equal((await finish()).code, 'used')
})

test('a yes counts for the keys that were shown, and two under one id are never mixed up', async t => {
  const service = await Service.start(t)
  const mac = service.machine('mac'), server = service.machine('server')
  await mac.signIn()
  const first = await server.byLink()
  const { body: { code } } = await first.finish()
  // The same sign-in with other keys, and somebody else's under the same id.
  const thief = service.machine('server', server.id)
  assert.equal((await thief.finish(first.login, first.said.code)).code, 'used')
  assert.equal((await thief.signInByLink()).code, 'id_taken')
  const swapped = service.machine('server', server.id)
  swapped.signing = server.signing
  assert.equal((await swapped.finish(first.login, first.said.code)).code, 'used', 'another Connect key')

  // Its own second try has a question of its own, and the first yes is none for it.
  const second = await server.byLink()
  let again = await second.finish()
  assert.equal((await first.finish()).code, 'used')
  if (again.body.code !== code) assert.equal((await decide(mac, server, code)).code, 'not_found')
  await decide(mac, server, again.body.code)
  assert.equal((await second.finish()).status, 200)
  // On the account its key is known, and nobody is asked again.
  assert.equal((await server.signInByLink()).status, 200)
  assert.equal((await thief.signInByLink()).code, 'id_taken')
})

test('four can wait at a time', async t => {
  const service = await Service.start(t)
  const mac = service.machine('mac')
  await mac.signIn()
  const many = Array.from({ length: 5 }, (_, n) => service.machine(`server ${n}`))
  const answers = []
  for (const one of many) answers.push(await one.signInByLink())
  assert.deepEqual(answers.map(({ status, code }) => code ?? status), [202, 202, 202, 202, 'too_many_waiting'])
  assert.equal(new Set(answers.slice(0, 4).map(({ body }) => body.code)).size, 4)
  await decide(mac, many[0], answers[0].body.code, false)
  assert.equal((await service.machine('next').signInByLink()).status, 202)
})

test('who came by link with nobody to allow it stays unconfirmed, and so does all it brings', async t => {
  const service = await Service.start(t)
  const first = service.machine('first'), phone = service.device('scanned'), member = service.machine('member')
  await first.signInByLink()
  await phone.redeem(await first.invite())
  await member.redeem(await first.invite('machine'))
  const second = service.machine('second')
  const asked = await second.byLink()
  const { body: { code } } = await asked.finish()
  await decide(first, second, code)
  const done = await asked.finish()
  assert.deepEqual(marks(done.body.directory), { first: true, scanned: true, member: true, second: true })
  // They can't vouch for each other or for themselves.
  for (const [by, of] of [[first, first], [first, second], [second, first]]) {
    assert.equal((await by.call('POST', `/v1/machines/${of.id}/confirm`)).code, 'bad_request')
  }
  assert.equal((await first.signInByLink()).status, 200)
  assert.equal(marks(await first.directory()).first, true, 'nor by the same link again')

  // The app of a computer and the app of a phone prove where they are.
  const mac = service.machine('mac'), own = service.device('own')
  await mac.signIn()
  await own.signIn()
  const link = await mac.link()
  assert.equal((await own.call('POST', `/v1/machines/${first.id}/confirm`)).code, 'unauthorized', 'a phone confirms nobody')
  assert.equal((await mac.call('POST', `/v1/devices/${first.id}/confirm`)).code, 'not_found')
  assert.equal((await mac.call('POST', `/v1/machines/${first.id}/confirm`)).status, 200)
  assert.equal(marks((await link.next()).directory).first, false)
  assert.equal((await mac.call('POST', `/v1/devices/${phone.id}/confirm`)).status, 200)
  // Signing in on it with its own app does it too, and so does an invite of one that is confirmed.
  await second.signIn()
  await member.redeem(await mac.invite('machine'))
  assert.deepEqual(marks(await mac.directory()), { first: false, scanned: false, member: false, second: false, mac: false, own: false })
  await first.signInByLink()
  assert.equal(marks(await mac.directory()).first, false, 'and it is not lost again')
})
