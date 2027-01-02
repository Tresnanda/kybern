import assert from 'node:assert/strict'
import { once } from 'node:events'
import net from 'node:net'
import { test } from 'node:test'
import { Service } from './service.mjs'

/** A client that never answers a close frame, and goes on sending until the connection itself is taken from it. */
async function rude(t, service, path, headers) {
  const { hostname, port } = new URL(service.url)
  const socket = net.connect(Number(port), hostname)
  t.after(() => socket.destroy())
  socket.on('error', () => {})
  socket.write([
    `GET ${path} HTTP/1.1`, `Host: ${hostname}`, 'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Version: 13',
    'Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==', ...headers, '', '',
  ].join('\r\n'))
  const [answer] = await once(socket, 'data')
  assert.match(answer.toString('latin1'), /^HTTP\/1\.1 101 /)
  let over = false
  socket.on('close', () => { over = true })
  return {
    /** Sends one message at a time, each answered by the count, and says how many the objects took before it was cut off. */
    async pour(called, most) {
      const message = Buffer.from([0x82, 0x81, 0, 0, 0, 0, 65])
      let sent = 0
      for (; !over && sent < most; sent++) {
        socket.write(message)
        while (!over && ((await service.counts()).calls[called] ?? 0) <= sent);
      }
      return { over, sent }
    },
  }
}

test('a closed relay socket that goes on sending is cut off, and the others come back', async t => {
  const service = await Service.start(t, { ACCOUNT_MESSAGES: 20, LEASE: 20 })
  const mac = service.machine('mac'), phone = service.device('phone')
  await mac.signIn()
  await phone.redeem(await mac.invite())
  const { ticket } = await phone.ticket(mac)
  const peer = await rude(t, service, '/v1/relay', [`Sec-WebSocket-Protocol: kybern.connect.v1, ticket.${ticket}`])
  await service.counts(true)
  const { over, sent } = await peer.pour('room.webSocketMessage', 300)
  assert.ok(over, 'the connection is gone')
  assert.ok(sent < 150, `${sent} messages for a day of 20`)
  await service.set({ vars: { ACCOUNT_MESSAGES: 1000 } })
  const link = await mac.link()
  assert.equal(link.directory.machines.length, 1)
  assert.deepEqual(await (await phone.dial(mac)).next(), { t: 'ready' })
})

test('whoever waits for a sign-in has nothing to say, and the sign-in goes on', async t => {
  const service = await Service.start(t)
  const mac = service.machine('mac')
  const login = await mac.startLogin('link')
  const polite = await mac.waitLogin(login)
  await polite.send('hello')
  assert.equal(await polite.closed, 1008)
  const waiting = await rude(t, service, `/v1/logins/${login.login_id}/wait`, [`Authorization: Bearer ${login.secret}`])
  await service.counts(true)
  const { over, sent } = await waiting.pour('login.webSocketMessage', 300)
  assert.ok(over, 'the connection is gone')
  assert.ok(sent < 50, `${sent} messages`)
  assert.equal((await service.request('GET', `/login/${login.login_id}`, { raw: true })).status, 200)
})
