// What the phone app costs on Kybern Connect. One person gets 100,000 messages a day, and an agent at work used to cost
// 240 a minute on every machine, whatever was on the screen. This runs the app's own runtime (`app.mjs`) and counts where
// Cloudflare does. `measure.mjs` gives the same figures for a minute.
import assert from 'node:assert/strict'
import test from 'node:test'
import { World, until } from './world.mjs'

/** A channel sends at most one message in this time (`SEND_EVERY_MS`), and a quicker one for a second after a tap. */
const PACE = 250
const TAP = Math.ceil(1000 / 30)
/** What else a turn on the screen may take: its start and end, and the lists read after it. */
const AROUND = 15
/** What a turn that is not on the screen may take, however long it is. */
const OUT_OF_SIGHT = 12

test('a thread costs messages while it is on the screen, and a phone in a pocket costs none', async t => {
  const world = await World.start(t)
  const { openThread, runtime, toBackground, toFront } = await import('./app.mjs')
  const [mac, mini] = await Promise.all([world.daemon('studio', { agentPace: 20 }), world.daemon('mini')])
  await mac.signIn()
  await mini.signIn()
  world.closers.push(() => {
    runtime.connect(null)
    runtime.resetMachineHub()
  })
  await runtime.boot()
  const signIn = await runtime.phoneConnect().signIn(world.url)
  const { back } = await world.approveInBrowser(signIn.url)
  await runtime.phoneConnect().returned(back.href)
  const phone = runtime.phoneConnect().deviceId
  const app = (what, read) => until(what, read, look => {
    const offs = [runtime.subscribeApp(look), runtime.machineHub().set.onChange(look)]
    return () => offs.forEach(off => off())
  })
  const live = ({ id }) => runtime.machineHub().set.connection(id)?.client.status === 'open'
  await app('both machines', () => live(mac) && live(mini) && runtime.listsAnswered())
  const row = id => runtime.getState().threads.find(thread => thread.id === id) ?? runtime.machineHub().view().threads.all.find(({ thread }) => thread.id === id)?.thread
  const shows = (screen, part) => until(() => `the screen to show "${part}". It shows "${screen.text().slice(-200)}"`, () => screen.text().includes(part), screen.onChange)

  /** Runs `work` until the app's list shows its threads at rest, and counts what it cost. */
  const cost = async work => {
    const [from, start] = [world.tap.messages.length, Date.now()]
    const ids = await work()
    await app('the rows to say that the work is done', () => ids.every(id => row(id)?.status === 'idle'))
    const sent = world.tap.messages.slice(from)
    return { all: sent.length, ms: Date.now() - start, of: id => sent.filter(({ room }) => room === id).length }
  }
  const work = async () => {
    const id = await mac.thread('stream 120')
    await mac.settled(id)
    return id
  }

  await work() // The first thread makes the project and starts the lists.
  const hidden = await cost(async () => [await work()])
  assert.ok(hidden.all <= OUT_OF_SIGHT, `a turn nobody watches took ${hidden.all} messages`)
  assert.equal(hidden.of(mini.id), 0, 'a machine where nothing happens costs nothing')

  let screen
  const shown = await cost(async () => {
    const id = await mac.thread('stream 120')
    screen = openThread(id)
    await shows(screen, 'piece-119 ')
    return [id]
  })
  const limit = (ms, taps) => ms / PACE + taps * TAP + AROUND
  assert.ok(shown.all <= limit(shown.ms, 1), `a turn on the screen took ${shown.all} messages in ${shown.ms} ms`)

  const three = await cost(async () => {
    screen.leave()
    const ids = await Promise.all([1, 2, 3].map(() => mac.thread('stream 120')))
    screen = openThread(ids[1])
    await shows(screen, 'piece-119 ')
    await Promise.all(ids.map(id => mac.settled(id)))
    return ids
  })
  assert.ok(three.all <= limit(three.ms, 2) + 2 * OUT_OF_SIGHT, `three turns, one on the screen, took ${three.all} messages in ${three.ms} ms`)

  // A thread that was read before, and went on out of sight, is whole when it is opened again.
  const again = await mac.thread('stream 80')
  openThread(again).leave()
  await mac.settled(again)
  screen.leave()
  screen = openThread(again)
  await shows(screen, 'piece-79 ')

  toBackground()
  const pocket = world.tap.messages.length
  const missed = await work()
  assert.equal(world.tap.messages.length, pocket, 'nothing is sent to a phone in a pocket')
  assert.equal(world.tap.relays(phone).length, 0, 'its sockets are closed')
  toFront()
  await app('the work it missed', () => row(missed)?.status === 'idle')
  t.diagnostic(`not open: ${hidden.all} in ${hidden.ms} ms, open: ${shown.all} in ${shown.ms} ms, three: ${three.all} in ${three.ms} ms`)
  screen.leave()
})
