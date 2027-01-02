// Kybern Connect from end to end, as a phone uses it: the shared client's machine set, real `kybernd` processes and the
// real service. Every scenario is judged by what a person would see. Needs a built kybernd: see the README.
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { connectProblem } from '../../../packages/kybern-client/src/connect/errors.ts'
import { parseConnectLink } from '../../../packages/kybern-client/src/connect/link.ts'
import { kybernClientFactory } from '../../../packages/kybern-client/src/machines.ts'
import { describeProblem } from '../../../packages/kybern-client/src/problems.ts'
import { startGate } from './tap.mjs'
import { World, connectSocket, phoneSocket, text, until } from './world.mjs'

const words = (error, action = 'do that') => describeProblem(error, { action })
/** What a phone with a problem of its account shows. */
const phoneProblem = ({ connect: { problem } }) => problem && words({ data: { problem: connectProblem(problem.code, problem.until) } })
const answers = async response => ({ status: response.status, body: await response.text() })

/** A computer and a phone on one account; the phone reaches it over Connect alone. */
async function pair(t, { vars, ...options } = {}) {
  const world = await World.start(t, vars)
  const mac = await world.daemon('studio', options)
  await mac.signIn()
  const phone = world.phone()
  await phone.signIn()
  void phone.set.ensureAll()
  await phone.reaches(mac.id, 'connect')
  return { world, mac, phone }
}

test('sign in, work with an agent, and the service learns nothing of it', async t => {
  const { world, mac, phone } = await pair(t)
  const client = phone.client(mac.id)
  const project_id = await mac.project()
  const start = (title, prompt, permission_mode) => client.call('threads.create', {
    project_id, title, provider: { kind: 'claude-code', instance: 'default' }, pin_account: false, permission_mode, use_worktree: false, message: text(prompt),
  })

  phone.follow(mac.id)
  const streamed = await start('Heliotrope budget', 'stream 90', 'full-access')
  const screen = await phone.open(mac.id, streamed.id)
  await screen.shows('piece-89 of the answer')
  assert.equal(screen.text().replaceAll('\n', ''), Array.from({ length: 90 }, (_, n) => `piece-${n} of the answer, `).join(''))

  const asking = await start('Quokka cleanup', 'ask rm -rf ./quokka-cache', 'supervised')
  const asked = await phone.open(mac.id, asking.id)
  const { approval } = await phone.hears(mac.id, 'the request', event => event.kind === 'approval_requested')
  await client.call('approvals.respond', { approval_id: approval.id, decision: 'allow_once' })
  await asked.shows('The command was allowed.')

  const file = Buffer.concat([randomBytes(700_000), Buffer.from('the axolotl report')])
  const sent = await client.fetch('/assets', { method: 'POST', headers: { 'content-type': 'application/pdf', 'x-kybern-filename': 'narwhal-plan.pdf' }, body: file })
  assert.equal(sent.status, 200)
  const back = await client.fetch(`/assets/${(await sent.json()).id}`)
  assert.ok(Buffer.from(await back.arrayBuffer()).equals(file))

  const known = world.known()
  for (const named of [mac.id, phone.id, 'Pixel 9', 'mona']) assert.ok(known.includes(named), `the recording holds what the service may know: ${named}`)
  const secrets = ['piece-', 'of the answer', 'Heliotrope', 'Quokka', 'quokka-cache', 'axolotl report', 'narwhal-plan', 'threads.create', 'The command was', mac.home]
  for (const secret of secrets) for (const [how, form] of inEveryForm(secret)) assert.ok(!known.includes(form), `the service saw "${secret}" ${how}`)
})

/** A text as it is, and as it looks inside base64 (where it depends on what comes before), hex and JSON's UTF-16. */
function inEveryForm(secret) {
  const bytes = Buffer.from(secret)
  const base64 = [0, 1, 2].map(before => Buffer.concat([Buffer.alloc(before), bytes]).toString('base64').slice(before && before + 1, -4))
  return [['as text', secret], ['in hex', bytes.toString('hex')], ['in UTF-16', Buffer.from(secret, 'utf16le').toString('latin1')], ...base64.map(form => ['in base64', form])]
}

test("a scanned link lets one phone in, and nobody after it or after five minutes", async t => {
  const world = await World.start(t)
  const mac = await world.daemon('studio')
  await mac.signIn()
  const link = await mac.invite()
  const phone = world.phone()
  await phone.redeem(link)
  void phone.set.ensureAll()
  const machine = await phone.reaches(mac.id, 'connect')
  assert.equal(machine.record.signingKey, parseConnectLink(link).signingKey)
  assert.equal((await phone.client(mac.id).call('daemon.info', {})).machine_id, mac.id)

  const second = world.phone({ name: 'Pixel 8' })
  await assert.rejects(second.redeem(link), { code: 'used' })
  const late = await mac.invite()
  await world.lab('set', { now: Date.now() + 6 * 60_000 })
  await assert.rejects(second.redeem(late), { code: 'expired' })
  await world.lab('set', { now: null })
  assert.deepEqual((await mac.call('connect.status')).devices.map(({ id }) => id), [phone.id])
  assert.equal(second.connect.account, undefined)
})

test('one sign-in adds every machine of the network', async t => {
  const { mac, mini, phone } = await network(t)
  await phone.reaches(mac.id, 'connect')
  await phone.reaches(mini.id, 'connect')
  assert.deepEqual([...phone.set.connections()].map(({ record }) => record.machineId).sort(), [mac.id, mini.id].sort())
  const { machines } = await mac.call('connect.status')
  assert.deepEqual(machines.map(({ id, member }) => [id, member]).sort(), [mac.id, mini.id].map(id => [id, true]).sort())
})

/** Two machines in one network, of which one signed in, and a phone on the account. */
async function network(t) {
  const world = await World.start(t)
  const [one, two] = await world.network('studio', 'mini')
  const mac = await world.daemon(one.name, one)
  const mini = await world.daemon(two.name, two)
  const members = status => status.members.length === 2
  await Promise.all([mac, mini].map(async daemon => {
    let status = await daemon.call('network.status')
    await until(() => `${daemon.name} to have a network: ${JSON.stringify(status).slice(0, 1500)}`, () => members(status), look => daemon.client.onNotification('network.changed', next => {
      status = next
      look()
    }))
  }))
  await mac.signIn()
  await mini.online()
  const phone = world.phone()
  await phone.signIn()
  void phone.set.ensureAll()
  return { world, mac, mini, phone }
}

test('a phone that comes home and leaves again misses nothing and hears nothing twice', async t => {
  const { world, mac, phone } = await pair(t)
  const part = name => join(world.home, name)
  phone.follow(mac.id)
  const id = await mac.thread(`stream 120 wait ${part('at-home')}`)
  const elsewhere = await mac.thread(`stream 120 wait ${part('elsewhere')}`)
  const screen = await phone.open(mac.id, id)
  await screen.shows('piece-59 ')
  const opened = screen.state.lastSeq

  const home = await startGate(mac.port)
  world.closers.push(home.stop)
  await phone.set.addMachine({ machineId: mac.id, name: 'studio', routes: [{ kind: 'direct_advertised', url: home.url }] })
  void phone.set.networkChanged()
  await phone.reaches(mac.id, 'direct_advertised')
  writeFileSync(part('at-home'), '')
  await screen.shows('piece-80 ')
  // Out of the door in the middle of a sentence.
  await home.close()
  await phone.reaches(mac.id, 'connect')
  writeFileSync(part('elsewhere'), '')
  await screen.shows('piece-119 ')
  await mac.settled(id)
  await mac.settled(elsewhere)
  await phone.hears(mac.id, 'the end of the turn', event => event.kind === 'turn_completed' && event.thread_id === id)

  const everything = Array.from({ length: 120 }, (_, n) => `piece-${n} of the answer, `).join('')
  assert.equal(screen.text().replaceAll('\n', ''), everything)
  const { events: all } = await mac.call('events.range', { thread_id: id, limit: 5000 })
  const since = events => events.filter(({ thread_id, seq }) => thread_id === id && seq > opened).map(({ seq }) => seq)
  assert.ok(since(all).length > 60)
  assert.deepEqual(since(phone.follow(mac.id).events), since(all), 'every event of the thread on the screen, once and in order')
  // The other thread was heard in part, on both ways. Opened now it is whole.
  const other = await phone.open(mac.id, elsewhere)
  assert.equal(other.text().replaceAll('\n', ''), everything)
})

test('a removed phone is out everywhere, also where nobody could be told', async t => {
  const { mac, mini, phone } = await network(t)
  await Promise.all([phone.reaches(mac.id, 'connect'), phone.reaches(mini.id, 'connect')])
  const tokens = new Map([mac, mini].map(({ id }) => [id, phone.credentials.get(id)]))
  // The token is the same one on every way: the machine's own address, and through another member.
  const direct = ({ id, port }) => fetch(`http://127.0.0.1:${port}/session`, { method: 'POST', headers: { authorization: `Bearer ${tokens.get(id)}` } })
  const through = () => fetch(`http://127.0.0.1:${mac.port}/relay/${mini.id}/http/session`, { method: 'POST', headers: { authorization: `Bearer ${tokens.get(mini.id)}`, 'x-kybern-relay-auth': `Bearer ${tokens.get(mac.id)}` } })
  for (const daemon of [mac, mini]) assert.equal((await direct(daemon)).status, 200)

  await mini.stop()
  await mac.call('connect.remove', { kind: 'device', id: phone.id })
  await phone.sees(mac.id, 'that it was removed', machine => machine.error?.code === 'connect_removed')
  assert.equal(phone.connect.problem.code, 'removed')
  assert.equal((await direct(mac)).status, 401)

  await mini.run()
  await mini.connectStatus('without the phone', ({ state, devices }) => state === 'online' && !devices.length)
  assert.equal((await direct(mini)).status, 401)
  assert.equal((await through()).status, 401)
  // It can't help itself to a new token either.
  phone.connect.retry()
  assert.equal((await phone.connect.open(mac.id)).kind, 'closed')
})

test('with approval on a phone waits, whatever the service says about it', async t => {
  const world = await World.start(t)
  const mac = await world.daemon('studio')
  await mac.signIn()
  await mac.call('connect.set', { require_approval: true })
  const phone = world.phone()
  await phone.signIn()
  void phone.set.ensureAll()
  const { error } = await phone.sees(mac.id, 'that it has to wait', machine => machine?.error?.code === 'waiting_for_approval')
  const { waiting } = await mac.connectStatus('a phone that waits', status => status.waiting.length)
  assert.deepEqual(waiting.map(({ device_id, code }) => [device_id, code]), [[phone.id, error.approvalCode]])
  assert.equal(phone.credentials.get(mac.id), undefined)
  await mac.call('connect.decide', { device_id: phone.id, allow: true })
  await phone.reaches(mac.id, 'connect')

  // The code on the computer's own screen needs no second yes.
  const scanned = world.phone({ name: 'Pixel 8' })
  await scanned.redeem(await mac.invite())
  void scanned.set.ensureAll()
  await scanned.reaches(mac.id, 'connect')

  // A service gone bad says the phone that was allowed has the keys of another one.
  phone.connect.suspend()
  const { account } = phone.connect
  const thief = world.phone({ id: phone.id, name: 'Pixel 9' })
  await assert.rejects(thief.signIn(), { code: 'id_taken' })
  const keys = thief.keys()
  await world.lab('forge', { space: 'account', name: account.id, id: phone.id, keys })
  await thief.signIn()
  void thief.set.ensureAll()
  await thief.sees(mac.id, 'that it has to wait', machine => machine?.error?.code === 'waiting_for_approval')
  assert.equal(thief.credentials.get(mac.id), undefined)
})

test('a computer that answers with another key is refused', async t => {
  const { world, mac, phone } = await pair(t)
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const connect_key = randomBytes(32)
  const cert = sign(null, Buffer.concat([Buffer.from(`kybern-connect-key-v1\0${mac.id}\0`), connect_key]), privateKey).toString('base64')
  const signing_key = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64')
  await world.lab('forge', { space: 'account', name: phone.connect.account.id, id: mac.id, keys: { signing_key, connect_key: connect_key.toString('base64'), cert } })
  phone.connect.suspend()
  await phone.connect.refresh()
  phone.connect.resume()
  void phone.set.networkChanged()
  const { error } = await phone.sees(mac.id, 'the wrong key', machine => machine.error?.code === 'key_changed')
  assert.match(error.message, /different key/)
  await assert.rejects(async () => phone.client(mac.id).call('daemon.info', {}), { name: 'OfflineError' })
})

test('a file over 25 MB says so on the way up, on the way down, and on a computer', async t => {
  const { world, mac, phone } = await pair(t)
  const big = Buffer.alloc(25 * 1024 * 1024 + 1)
  const tooBig = error => words(error).title === 'This file is too big for Kybern Connect'
  const upload = (client, body) => client.fetch('/assets', { method: 'POST', headers: { 'content-type': 'video/mp4', 'x-kybern-filename': 'big.mp4' }, body })
  const before = world.tap.messages.length
  await assert.rejects(upload(phone.client(mac.id), big), tooBig)
  assert.equal(world.tap.messages.length, before, 'it cost no message')

  const kept = await (await fetch(`http://127.0.0.1:${mac.port}/assets`, { method: 'POST', headers: { ...mac.client.request('/assets').headers, 'content-type': 'video/mp4', 'x-kybern-filename': 'big.mp4' }, body: big })).json()
  await assert.rejects(phone.client(mac.id).fetch(`/assets/${kept.id}`), tooBig)

  // A desktop goes through its own daemon, which speaks for the channel.
  const desk = await world.daemon('desk')
  await desk.signIn()
  const { token } = await desk.call('network.client_grant', { machine_id: mac.id, device_id: 'desktop' })
  const client = kybernClientFactory(phoneSocket)({
    record: { machineId: mac.id, name: 'studio', routes: [], member: false }, token, relayToken: desk.client.endpoint.token,
    route: { kind: 'connect', url: `http://127.0.0.1:${desk.port}/relay/${mac.id}`, via: desk.id },
  })
  world.closers.push(() => client.close())
  client.connect()
  await until('the desktop to reach the other computer', () => client.status === 'open', look => client.onStatus(look))
  assert.equal((await upload(client, Buffer.from('small'))).status, 200)
  await assert.rejects(upload(client, big), tooBig)
  // The phone's connection is as good as before.
  assert.equal((await answers(await upload(phone.client(mac.id), Buffer.from('small')))).status, 200)
})

for (const [name, vars, code, title] of [
  ["the person's day", { LEASE: '10', ACCOUNT_MESSAGES: '120' }, 'connect_person_limit', "You've reached today's limit of Kybern Connect"],
  ["the service's day", { LEASE: '10', SERVICE_MESSAGES: '120' }, 'connect_service_limit', 'Kybern Connect is full for today'],
]) {
  test(`${name} ends in the middle of work, and the phone says when it goes on`, async t => {
    const { world, mac, phone } = await pair(t, { vars })
    const client = phone.client(mac.id)
    // Use it up: each call is a message there and one back.
    const calls = (async () => { for (;;) await client.call('daemon.info', {}) })()
    await assert.rejects(calls)
    const { error } = await phone.sees(mac.id, 'the limit', machine => machine.error?.code === code)
    const midnight = new Date(error.until).toISOString()
    assert.match(midnight, /T00:00:00\.000Z$/)
    const shown = phoneProblem(phone)
    assert.equal(shown.title, title)
    assert.match(shown.body, /^It starts again at .*threads keep running/)
    if (code !== 'connect_person_limit') return
    // The computer may have some of its share left, and goes on with it. Without one it says the same.
    await world.lab('set', { vars: { ACCOUNT_MESSAGES: '1' } })
    await mac.stop()
    await mac.run()
    const { problem } = await mac.connectStatus('the limit', status => status.problem)
    assert.equal(words({ data: { problem } }).title, title)
  })
}

test('a computer too many is told so, and the others stay', async t => {
  const world = await World.start(t, { MACHINES: '1' })
  const [mac, mini] = await Promise.all([world.daemon('studio'), world.daemon('mini')])
  await mac.signIn()
  const { url } = await mini.call('connect.sign_in')
  await world.approveInBrowser(url)
  const { state, problem } = await mini.connectStatus('why not', status => status.problem)
  assert.equal(state, 'signed_out')
  assert.equal(words({ data: { problem } }).title, 'No room for another computer')
  assert.deepEqual((await mac.online()).machines.map(({ id }) => id), [mac.id])
})
