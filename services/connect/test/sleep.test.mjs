import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { framed, Service } from './service.mjs'

// The one test that waits. workerd takes an object out of memory after ten idle seconds, as Cloudflare does; only then
// does Cloudflare stop billing a room with open sockets. Both halves run side by side.
const IDLE = 14_000
const PING_EVERY = 2_000

async function idle(t, plain) {
  const service = await Service.start(t)
  const mac = service.machine(), phone = service.device()
  await mac.signIn()
  await phone.redeem(await mac.invite())
  await service.set({ plain })
  const link = await mac.link()
  const peer = await phone.dial(mac)
  await peer.next()
  const before = await service.who('room', mac.room())
  await service.counts(true)
  let answers = 0
  const started = performance.now()
  while (performance.now() - started < IDLE) {
    await Promise.all([link.ping(), peer.ping()])
    if (!plain) {
      peer.raw.send('p')
      answers += await peer.next() === 'q' ? 1 : 0
    }
    await sleep(PING_EVERY)
  }
  const { calls } = await service.counts()
  const slept = before !== await service.who('room', mac.room())
  return { service, mac, phone, link, peer, slept, answers, calls }
}

test('an idle room leaves memory', { concurrency: true }, async t => {
  await Promise.all([
    t.test('first the proof that this test sees a room that stays: plain accept()', async t => {
      const { slept } = await idle(t, true)
      assert.equal(slept, false)
    }),
    t.test('with its host linked, a peer connected, and both keep-alives running', async t => {
      const { mac, phone, link, peer, slept, answers, calls } = await idle(t, false)
      assert.equal(slept, true)
      assert.ok(answers >= 5)
      assert.deepEqual(calls, {})
      // And the woken room knows everything it knew.
      const { ch } = await link.next()
      await peer.send(Buffer.from('good morning'))
      assert.equal((await link.next()).subarray(4).toString(), 'good morning')
      await link.send(framed(ch, 'hello'))
      assert.equal((await peer.next()).toString(), 'hello')
      const second = await phone.dial(mac)
      assert.equal(await peer.closed, 4001)
      assert.deepEqual([await link.next(), (await link.next()).ch], [{ t: 'close', ch }, ch + 1])
      await link.close()
      assert.deepEqual([await second.next(), await second.next()], [{ t: 'ready' }, { t: 'waiting' }])
    }),
  ])
})
