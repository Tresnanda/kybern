// The encrypted channel on its own: handshake, records, frames, credit, pace, and HTTP over it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { concat, fromHex, fromUtf8, toBase64, toHex, utf8 } from "../src/connect/bytes.ts";
import { Channel, WINDOW } from "../src/connect/channel.ts";
import { randomSecret } from "../src/connect/crypto.ts";
import { FRAME, FrameReader, MAX_RELAY_MESSAGE, encodeFrame, splitRecords } from "../src/connect/frames.ts";
import { MAX_BODY, channelFetch } from "../src/connect/http.ts";
import { CONNECT_SERVICE } from "../src/connect/address.ts";
import { connectLink, parseConnectLink, serviceBase } from "../src/connect/link.ts";
import { HostHandshake, PeerHandshake, connectPrologue, keyPair } from "../src/connect/noise.ts";
import { ConnectService, nextUtcDay } from "../src/connect/service.ts";
import { ConnectSocket } from "../src/connect/socket.ts";
import { nodeCrypto as crypto } from "./connect-crypto.mjs";
import { checkFixture, checkVector, fixtureFiles, vectors } from "./connect-fixtures.mjs";
import { manualClock } from "./machine-fakes.mjs";
import { routeRefusal, orderRoutes } from "../src/machineRoutes.ts";

// ---- the handshake ----

test("the published vectors for Noise_IK_25519_ChaChaPoly_SHA256", async () => {
  assert.ok(vectors.length >= 2);
  for (const vector of vectors) await checkVector(crypto, vector);
});

for (const { name, url } of fixtureFiles)
  for (const fixture of JSON.parse(readFileSync(url, "utf8")).cases) test(`${name}: ${fixture.name}`, () => checkFixture(crypto, fixture));

async function shake({ hostId = "host", peerId = "phone", peerSees } = {}) {
  const me = keyPair(crypto), host = keyPair(crypto);
  const peer = new PeerHandshake({ crypto, prologue: connectPrologue("host", "phone"), static: me, remoteStatic: peerSees ?? host.publicKey });
  const answerer = new HostHandshake({ crypto, prologue: connectPrologue(hostId, peerId), static: host });
  const hello = await answerer.read(await peer.write(utf8('{"v":1}')));
  assert.equal(toHex(hello.peerStatic), toHex(me.publicKey));
  const { message, keys } = await answerer.write(utf8('{"v":1}'));
  return { peer: (await peer.read(message)).keys, host: keys };
}

test("a handshake for another host, peer or key does not open", async () => {
  await shake();
  await assert.rejects(shake({ hostId: "other" }));
  await assert.rejects(shake({ peerId: "other" }));
  await assert.rejects(shake({ peerSees: keyPair(crypto).publicKey }));
});

test("a key is never made without a random source", () => {
  assert.throws(() => randomSecret({ ...crypto, random: () => {} }), /no secure random source/);
  assert.throws(() => randomSecret({ ...crypto, random: () => { throw new Error("none"); } }), /none/);
});

test("after one message that does not decrypt, nothing is read any more", async () => {
  const { peer, host } = await shake();
  const one = peer.send.encrypt(utf8("one")), two = peer.send.encrypt(utf8("two"));
  const bad = one.slice();
  bad[0] ^= 1;
  assert.throws(() => host.receive.decrypt(bad));
  assert.throws(() => host.receive.decrypt(one));
  assert.throws(() => host.receive.decrypt(two));
});

// ---- frames ----

test("frames come out whole however their bytes are cut", () => {
  const frames = [[FRAME.text, 1, utf8("hello")], [FRAME.end, 1, new Uint8Array(0)], [FRAME.binary, 3, new Uint8Array(300).fill(7)], [FRAME.credit, 3, Uint8Array.of(0, 0, 1, 0)]];
  const all = concat(...frames.map((frame) => encodeFrame(...frame)));
  for (const size of [1, 2, 8, 9, 10, 64, all.length]) {
    const reader = new FrameReader();
    const read = [];
    for (let at = 0; at < all.length; at += size) for (const frame of reader.push(all.subarray(at, at + size))) read.push([frame.type, frame.stream, toHex(frame.body)]);
    assert.deepEqual(read, frames.map(([type, stream, body]) => [type, stream, toHex(body)]), `pieces of ${size}`);
  }
});

test("lengths that do not add up are refused", () => {
  assert.throws(() => splitRecords(new Uint8Array(0)));
  assert.throws(() => splitRecords(Uint8Array.of(0, 50, 1, 2, 3)));
  assert.throws(() => splitRecords(new Uint8Array(MAX_RELAY_MESSAGE + 1)));
  const long = new Uint8Array(9);
  long[0] = FRAME.reset;
  new DataView(long.buffer).setUint32(5, 1 << 30);
  assert.throws(() => [...new FrameReader().push(long)]);
});

// ---- two ends ----

/** A peer and a host joined back to back. `wire` has every relay message with the time it was sent. */
async function pair({ onOpen } = {}) {
  const clock = manualClock();
  const keys = await shake();
  const wire = [];
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  const side = (name, mine, other) => new Channel({
    keys: mine, clock, pause: turn, ...(name === "host" ? { onOpen } : {}),
    send: (message) => {
      wire.push({ from: name, at: clock.now(), size: message.length });
      queueMicrotask(() => other().receive(message));
    },
  });
  const peer = side("peer", keys.peer, () => host);
  const host = side("host", keys.host, () => peer);
  const until = async (condition) => {
    for (let i = 0; i < 20_000; i++) {
      if (condition()) return;
      await clock.advance(5);
    }
    throw new Error("never");
  };
  return { clock, peer, host, wire, until };
}
const echoHost = (got) => (stream) => ({ onText: (body) => { got.push(fromUtf8(body)); stream.consumed(body.length); } });

test("what is sent together shares a message; after that, one every 250 ms, or 30 ms while the other side talks", async () => {
  const got = [];
  let answering;
  const { clock, peer, wire, until } = await pair({ onOpen: (stream) => { answering = stream; return echoHost(got)(stream); } });
  const start = clock.now();
  const stream = peer.open({ kind: "ws", path: "/ws", headers: [] }, {});
  stream.text("1");
  stream.text("2");
  await until(() => got.length === 2);
  assert.equal(wire.length, 1, "opening and the first two messages are one");
  assert.equal(wire[0].at, start, "at once after a quiet moment");
  // Ten a second and a half while nobody answers.
  for (let i = 0; i < 15; i++) { stream.text("x"); await clock.advance(100); }
  const alone = wire.length - 1;
  assert.ok(alone >= 5 && alone <= 7, `${alone} messages in 1.5 s`);
  const before = wire.length;
  answering.text("hello");
  await clock.advance(1);
  const from = clock.now();
  for (let i = 0; i < 10; i++) { stream.text("y"); await clock.advance(10); }
  const lively = wire.slice(before).filter((message) => message.from === "peer" && message.at >= from).length;
  assert.ok(lively >= 3 && lively <= 4, `${lively} messages in 100 ms`);
  // A quiet moment later a key press goes at once.
  await clock.advance(5_000);
  const typed = clock.now();
  stream.text("z");
  await clock.flush();
  assert.equal(wire.at(-1).at, typed);
});

test("a streamed reply costs the reader no message of its own", async () => {
  const got = [];
  let server;
  const { clock, peer, wire, until } = await pair({ onOpen: (stream) => { server = stream; return {}; } });
  const stream = peer.open({ kind: "ws", path: "/ws", headers: [] }, { onText: (body) => { got.push(body.length); stream.consumed(body.length); } });
  await until(() => server);
  await clock.advance(2_000);
  const before = wire.length;
  // Ten seconds of a reply, 40 deltas a second.
  for (let i = 0; i < 400; i++) { server.text("x".repeat(180)); await clock.advance(25); }
  await until(() => got.length === 400);
  const sent = wire.slice(before);
  assert.equal(sent.filter((message) => message.from === "peer").length, 0);
  assert.ok(sent.length <= 42, `${sent.length} messages for ten seconds`);
});

test("credit: a sender stops at the window, and the reader answers rarely", async () => {
  let server;
  const { peer, wire, until } = await pair({ onOpen: (stream) => { server = stream; return {}; } });
  let received = 0;
  let reading = false;
  const held = [];
  const stream = peer.open({ kind: "http", path: "/", headers: [] }, { onBinary: (body) => { received += body.length; if (reading) stream.consumed(body.length); else held.push(body.length); } });
  await until(() => server);
  const piece = new Uint8Array(256 * 1024).fill(1);
  const total = 3 * WINDOW;
  let sent = 0;
  void (async () => { for (; sent < total; sent += piece.length) { server.binary(piece); await server.room(); } })();
  await until(() => received >= WINDOW);
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(received, WINDOW, "nothing more until the reader used what it has");
  reading = true;
  for (const length of held.splice(0)) stream.consumed(length);
  await until(() => received === total);
  assert.ok(wire.filter((message) => message.from === "peer").length <= 1 + total / (WINDOW / 2), "one acknowledgement per 2 MiB at most");
  assert.ok(wire.every((message) => message.size <= MAX_RELAY_MESSAGE));
});

test("a WebSocket message larger than the window still arrives whole", async () => {
  let got;
  const { peer, until } = await pair({ onOpen: () => ({ onText: (body) => (got = body.length) }) });
  const stream = peer.open({ kind: "ws", path: "/ws", headers: [] }, {});
  stream.text("x".repeat(WINDOW + 100_000));
  stream.text("after");
  await until(() => got !== undefined);
  assert.equal(got, WINDOW + 100_000);
});

test("at most 32 streams; a request waits for a place", async () => {
  const servers = [];
  const { peer, until } = await pair({ onOpen: (stream) => { servers.push(stream); return {}; } });
  const requests = Array.from({ length: 40 }, (_, i) => channelFetch(peer, `/${i}`).then((response) => response.status));
  await until(() => servers.length === 28);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(peer.openStreams, 28, "four stay free for WebSockets");
  for (let i = 0; i < 40; i++) {
    await until(() => servers[i]);
    servers[i].head({ status: 204, headers: [] });
    servers[i].end();
  }
  let statuses;
  void Promise.all(requests).then((all) => (statuses = all));
  await until(() => statuses);
  assert.equal(statuses.length, 40);
});

// ---- HTTP ----

/** A host that answers every request with `answer(open, body)`. */
const httpHost = (answer, seen = {}) => (stream, open) => {
  const parts = [];
  return {
    onBinary: (body) => { parts.push(body.slice()); stream.consumed(body.length); },
    onReset: (code) => (seen.reset = code),
    onEnd: () => void (async () => {
      const { status = 200, headers = [], body = new Uint8Array(0), stop } = answer(open, concat(...parts));
      stream.head({ status, headers });
      for (let at = 0; at < body.length && !stream.closed; at += 256 * 1024) { stream.binary(body.subarray(at, at + 256 * 1024)); await stream.room(); }
      if (!stop) stream.end();
    })(),
  };
};
async function request(path, init, answer) {
  const seen = {};
  const ends = await pair({ onOpen: httpHost(answer, seen) });
  let result;
  channelFetch(ends.peer, path, init).then(async (response) => ({ response, body: await response.bytes() })).then((ok) => (result = ok), (error) => (result = { error }));
  await ends.until(() => result);
  await ends.clock.advance(300);
  return { ...result, seen, ...ends };
}

test("a request carries its method, headers and body, and the answer comes back", async () => {
  const upload = new Uint8Array(700_000).map((_, i) => i & 255);
  const { response, body, peer } = await request("/assets?x=1", { method: "post", headers: { "X-Kybern-Filename": "a.png" }, body: upload }, (open, sent) => {
    assert.equal(open.method, "POST");
    assert.equal(open.path, "/assets?x=1");
    assert.deepEqual(open.headers, [["x-kybern-filename", "a.png"]]);
    return { status: 201, headers: [["content-type", "image/png"]], body: sent };
  });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.equal(toHex(body), toHex(upload));
  assert.equal(peer.openStreams, 0);
});

test("a body over 25 MiB is refused on both sides", async () => {
  const big = new Uint8Array(MAX_BODY + 1);
  const upload = await request("/assets", { method: "POST", body: big }, () => assert.fail("nothing may be sent"));
  assert.equal(upload.error.code, "file_too_big");
  assert.equal(upload.wire.length, 0);
  const known = await request("/assets/1", {}, () => ({ headers: [["Content-Length", String(big.length)]], stop: true }));
  assert.equal(known.error.code, "file_too_big");
  assert.equal(known.seen.reset, "too_big", "told before the body came");
  const unknown = await request("/assets/1", {}, () => ({ body: new Uint8Array(MAX_BODY + 8 * 1024 * 1024) }));
  assert.equal(unknown.error.code, "file_too_big");
  assert.equal(unknown.seen.reset, "too_big");
});

test("cancelling ends the stream on the machine too", async () => {
  const seen = {};
  const { peer, until } = await pair({ onOpen: httpHost(() => ({ body: new Uint8Array(1000), stop: true }), seen) });
  const controller = new AbortController();
  let error;
  channelFetch(peer, "/assets/1", { signal: controller.signal }).then((response) => response.bytes()).catch((reason) => (error = reason));
  await until(() => peer.openStreams === 1);
  controller.abort();
  await until(() => error && seen.reset);
  assert.equal(seen.reset, "cancelled");
  assert.equal(peer.openStreams, 0);
});

test("a closed channel fails what was under way", async () => {
  const { peer, until } = await pair({ onOpen: () => ({}) });
  let error;
  let closed;
  channelFetch(peer, "/x").catch((reason) => (error = reason));
  const socket = new ConnectSocket("connect://host/ws", "/ws", [], Promise.resolve(peer));
  socket.onclose = (event) => (closed = event.code);
  await until(() => peer.openStreams === 2);
  peer.close();
  await until(() => error && closed);
  assert.equal(error.code, "channel_closed");
  assert.equal(closed, 1006);
});

test("a machine that refuses a socket closes it as its own socket would", async () => {
  for (const [body, path, expected] of [[{ code: "refused", status: 401 }, "/ws", 4401], [{ code: 4401 }, "/ws", 4401], [{ code: "refused", status: 401 }, "/relay/b/ws", 1006], [{ code: "gone" }, "/ws", 1006]]) {
    const { peer, host, until } = await pair({ onOpen: (stream) => { queueMicrotask(() => { stream.abort("x"); host.enqueue(FRAME.reset, stream.id, utf8(JSON.stringify(body))); }); return {}; } });
    let closed;
    const socket = new ConnectSocket("", path, [], Promise.resolve(peer));
    socket.onclose = (event) => (closed = event.code);
    await until(() => closed);
    assert.equal(closed, expected);
  }
});

// ---- links, addresses and signatures ----

const LINK = { service: "https://connect.example.com", invite: "aW52aXRlLTEyMzQ1", secret: "c2VjcmV0LTEyMzQ1", machineId: "0190-studio", name: "Ada's Studio", signingKey: toBase64(new Uint8Array(32).fill(5)) };
test("a scanned link is read strictly", () => {
  const link = connectLink(LINK);
  assert.deepEqual(parseConnectLink(` ${link}\n`), LINK);
  const bad = [
    link.replace("https://", "http://"),
    link.replace("connect.example.com", "connect.example.com.evil.example"),
    link.replace("/c#", "/c?x=1#"),
    `${link}!`,
    `${link}=`,
    `${link},more`,
    link.slice(0, link.lastIndexOf(",")),
    link.replace("#1,", "#2,"),
    link.replace(",", "%2C"),
    `${CONNECT_SERVICE}/c#`,
    `https://evil.example/?${link}`,
    "kybern://pair?code=123456",
    connectLink({ ...LINK, service: "http://connect.example.com" }),
    connectLink({ ...LINK, service: "https://user@connect.example.com" }),
    connectLink({ ...LINK, service: "https://connect.example.com/?x" }),
    connectLink({ ...LINK, signingKey: toBase64(new Uint8Array(31)) }),
    connectLink({ ...LINK, machineId: "a/b" }),
    connectLink({ ...LINK, machineId: ".." }),
    connectLink({ ...LINK, name: "a\u0000b" }),
    connectLink({ ...LINK, invite: undefined }),
  ];
  for (const text of bad) assert.equal(parseConnectLink(text), null, text);
  assert.equal(serviceBase("https://Connect.example.com/api/"), "https://connect.example.com/api");
  assert.equal(serviceBase("http://127.0.0.1:8787"), "http://127.0.0.1:8787");
  assert.equal(serviceBase("https://a.example/../b"), undefined);
});

test("a signed call covers the method, the path, the time and the body", () => {
  const clock = manualClock();
  const signing = { secret: fromHex("11".repeat(32)) };
  signing.publicKey = crypto.ed25519PublicKey(signing.secret);
  const me = { id: "phone.1", name: "", os: "", signing, connect: keyPair(crypto) };
  const service = new ConnectService("https://connect.example.com", { crypto, clock, fetch: () => assert.fail(), socket: () => assert.fail() });
  const header = service.authorization(me, "4711", "POST", "/v1/tickets", utf8('{"host":"a"}'));
  const seconds = clock.now() / 1000;
  const match = /^Kybern1 4711\.phone\.1\.(\d+)\.([\w-]{86})$/.exec(header);
  assert.equal(Number(match[1]), seconds);
  const hash = toHex(crypto.sha256(utf8('{"host":"a"}')));
  const signature = Uint8Array.from(Buffer.from(match[2], "base64url"));
  assert.ok(crypto.verify(signature, utf8(`kybern-connect-api-v1\0POST\n/v1/tickets\n${seconds}\n${hash}`), signing.publicKey));
});

test("the day ends at 00:00 UTC", () => {
  assert.equal(nextUtcDay(Date.parse("2026-10-28T23:59:59.999Z")), Date.parse("2026-10-29T00:00:00Z"));
  assert.equal(nextUtcDay(Date.parse("2026-10-29T00:00:00Z")), Date.parse("2026-10-30T00:00:00Z"));
});

test("Connect comes after a relay, and a relay through Connect last", () => {
  const routes = [
    { kind: "relay", url: "connect://a/relay/b", via: "a" },
    { kind: "connect", url: "connect://b" },
    { kind: "relay", url: "http://100.64.0.1:4173/relay/b", via: "a" },
    { kind: "direct_tailnet", url: "http://100.64.0.2:4173" },
  ];
  assert.deepEqual(orderRoutes(routes).map((route) => route.url), [routes[3], routes[2], routes[1], routes[0]].map((route) => route.url));
  assert.ok(routes.every((route) => routeRefusal(route) === undefined));
  assert.ok(routeRefusal({ kind: "direct_advertised", url: "connect://b" }));
  assert.ok(routeRefusal({ kind: "connect", url: "connect://" }));
});
