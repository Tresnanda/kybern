import { connect, createServer } from 'node:net'

/**
 * A wire in front of the service that notes everything on it, in both directions: what the service receives is `heard`,
 * with the masking of WebSocket frames undone, so that it can be searched. Nothing is changed on the way, except that
 * compressed sockets aren't offered, because their bytes couldn't be read here either.
 */
export async function startTap(port) {
  const tap = { heard: [], messages: [], sockets: new Set() }
  const server = createServer(client => {
    const service = connect(port, '127.0.0.1')
    /** `relay` is what the ticket says about a relay socket: whose it is, and which room's. */
    const pair = { client, service, relay: undefined }
    tap.sockets.add(pair)
    for (const socket of [client, service]) {
      socket.setNoDelay(true)
      socket.on('error', () => {})
      socket.on('close', () => {
        client.destroy()
        service.destroy()
        tap.sockets.delete(pair)
      })
    }
    const requests = reader(tap, pair)
    client.on('data', chunk => service.write(requests(chunk)))
    service.on('data', chunk => client.write(chunk))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return Object.assign(tap, {
    url: `http://127.0.0.1:${server.address().port}`,
    /** The open relay sockets of a machine or device. */
    relays: id => [...tap.sockets].filter(({ relay }) => relay?.i === id),
    /** The network to the service goes away, without a word to anyone. */
    cut() {
      for (const { client } of tap.sockets) client.destroy()
    },
    stop: () => new Promise(resolve => {
      server.close(resolve)
      tap.cut()
    }),
  })
}

/** An address that leads to a port on this computer until it is closed, as a home network does for someone who leaves. */
export async function startGate(port) {
  const sockets = new Set()
  const server = createServer(client => {
    const target = connect(port, '127.0.0.1')
    for (const [socket, other] of [[client, target], [target, client]]) {
      sockets.add(socket)
      socket.on('error', () => {})
      socket.on('close', () => {
        sockets.delete(socket)
        other.destroy()
      })
      socket.pipe(other)
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const close = () => new Promise(resolve => {
    server.close(resolve)
    for (const socket of sockets) socket.destroy()
  })
  return { url: `http://127.0.0.1:${server.address().port}`, close, stop: () => server.listening ? close() : undefined }
}

/** Reads what one connection sends. Answers with the bytes to pass on. */
function reader(tap, pair) {
  let frames
  return chunk => {
    if (frames) {
      frames(chunk)
      return chunk
    }
    const text = chunk.toString('latin1')
    const head = text.indexOf('\r\n\r\n')
    if (head < 0 || !/^upgrade: *websocket/im.test(text.slice(0, head))) {
      tap.heard.push(chunk)
      return chunk
    }
    const asked = text.slice(0, head).replace(/^sec-websocket-extensions:.*\r\n/im, '').replace(/\r\nsec-websocket-extensions:.*$/im, '')
    tap.heard.push(Buffer.from(asked, 'latin1'))
    const ticket = /ticket\.([\w-]+)/.exec(asked)?.[1]
    if (ticket) pair.relay = JSON.parse(Buffer.from(ticket, 'base64url'))
    frames = frameReader(tap, pair)
    const rest = chunk.subarray(head + 4)
    if (rest.length) frames(rest)
    return Buffer.concat([Buffer.from(`${asked}\r\n\r\n`, 'latin1'), rest])
  }
}

function frameReader(tap, { relay }) {
  let waiting = Buffer.alloc(0)
  return chunk => {
    waiting = Buffer.concat([waiting, chunk])
    for (;;) {
      if (waiting.length < 2) return
      const short = waiting[1] & 127
      const at = short === 126 ? 4 : short === 127 ? 10 : 2
      if (waiting.length < at + 4) return
      const length = short === 126 ? waiting.readUInt16BE(2) : short === 127 ? Number(waiting.readBigUInt64BE(2)) : short
      if (waiting.length < at + 4 + length) return
      const mask = waiting.subarray(at, at + 4)
      const body = Buffer.from(waiting.subarray(at + 4, at + 4 + length))
      for (let i = 0; i < length; i++) body[i] ^= mask[i & 3]
      const [whole, kind] = [!!(waiting[0] & 128), waiting[0] & 15]
      waiting = waiting.subarray(at + 4 + length)
      tap.heard.push(body)
      // What Cloudflare counts: each message that comes in on a relay socket, apart from the keep-alive it answers itself.
      if (relay && whole && kind < 3 && body.toString('latin1') !== 'p') tap.messages.push({ from: relay.i, room: relay.h, bytes: length })
    }
  }
}
