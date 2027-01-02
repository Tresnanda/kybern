// A small Kybern Connect for tests, over real sockets on 127.0.0.1: the service (logins, invites, directory, tickets and
// rooms), computers that link to it and answer channels, and the daemon both the channel and a direct address lead to.
// It follows docs/design/connect.md and keeps every byte the service forwarded, so a test can show it read none of it.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { ConnectClient } from "../src/connect/connect.ts";
import { concat, fromBase64, fromBase64Url, fromUtf8, nulJoined, toBase64, toHex, utf8 } from "../src/connect/bytes.ts";
import { Channel } from "../src/connect/channel.ts";
import { HostHandshake, connectPrologue, keyPair } from "../src/connect/noise.ts";
import { wellKnownProofMessage } from "../src/machineRoutes.ts";
import { MachineSet, randomNonce } from "../src/machines.ts";
import { PROTOCOL_VERSION } from "../src/types.ts";
import { nodeCrypto as crypto } from "./connect-crypto.mjs";
import { manualClock, memoryCredentials, memoryStore } from "./machine-fakes.mjs";

const json = (value) => JSON.stringify(value);

// ---- a WebSocket server, as much of RFC 6455 as the tests need ----

function accept(request, socket, protocol) {
  const key = createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${key}\r\n${protocol ? `Sec-WebSocket-Protocol: ${protocol}\r\n` : ""}\r\n`);
  socket.setNoDelay(true);
  const ws = { onmessage: () => {}, onclose: () => {}, closed: false };
  const frame = (opcode, body) => {
    const head = body.length < 126 ? Buffer.from([0x80 | opcode, body.length]) : body.length < 65536 ? Buffer.from([0x80 | opcode, 126, body.length >> 8, body.length & 255]) : Buffer.concat([Buffer.from([0x80 | opcode, 127, 0, 0, 0, 0]), Buffer.from(Uint32Array.of(body.length).buffer).swap32()]);
    if (!socket.destroyed) socket.write(Buffer.concat([head, body]));
  };
  ws.send = (data) => (typeof data === "string" ? frame(1, Buffer.from(data)) : frame(2, Buffer.from(data)));
  const ended = (code) => {
    if (ws.closed) return;
    ws.closed = true;
    ws.onclose(code);
  };
  ws.close = (code = 1000) => {
    if (ws.closed) return;
    frame(8, Buffer.from([code >> 8, code & 255]));
    socket.end();
    ended(code);
  };
  /** The network went away: no close frame. */
  ws.cut = () => {
    socket.destroy();
    ended(1006);
  };
  let buffer = Buffer.alloc(0);
  let parts = [];
  let kind = 0;
  socket.on("data", (data) => {
    buffer = Buffer.concat([buffer, data]);
    for (;;) {
      if (buffer.length < 2) return;
      let length = buffer[1] & 127;
      let at = 2;
      if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); at = 4; }
      else if (length === 127) { if (buffer.length < 10) return; length = buffer.readUInt32BE(6); at = 10; }
      if (buffer.length < at + 4 + length) return;
      const mask = buffer.subarray(at, at + 4);
      const body = Buffer.from(buffer.subarray(at + 4, at + 4 + length));
      for (let i = 0; i < length; i++) body[i] ^= mask[i & 3];
      const opcode = buffer[0] & 15;
      const fin = buffer[0] & 128;
      buffer = buffer.subarray(at + 4 + length);
      if (opcode === 8) { socket.end(); ended(length >= 2 ? body.readUInt16BE(0) : 1005); return; }
      if (opcode === 9) frame(10, body);
      if (opcode > 2) continue;
      if (opcode) { kind = opcode; parts = []; }
      parts.push(body);
      if (fin) ws.onmessage(kind === 1 ? Buffer.concat(parts).toString() : new Uint8Array(Buffer.concat(parts)));
    }
  });
  socket.on("close", () => ended(1006));
  socket.on("error", () => {});
  return ws;
}

async function listen(onRequest, onUpgrade) {
  const sockets = new Set();
  const server = createServer(async (request, response) => {
    const parts = [];
    for await (const part of request) parts.push(part);
    const answer = (await onRequest(request, Buffer.concat(parts))) ?? { status: 404 };
    response.writeHead(answer.status, Object.fromEntries(answer.headers ?? []));
    response.end(answer.body === undefined ? "" : Buffer.from(answer.body));
  });
  server.on("upgrade", onUpgrade);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(resolve);
    }),
  };
}

// ---- the daemon ----

/** What `kybernd` answers, as far as the client asks here. Events are numbered from 1 and kept. */
export class TestDaemon {
  constructor(world, id) {
    this.world = world;
    this.id = id;
    this.signing = { secret: new Uint8Array(randomBytes(32)) };
    this.signing.publicKey = crypto.ed25519PublicKey(this.signing.secret);
    this.signingKey = toBase64(this.signing.publicKey);
    this.tokens = new Set();
    this.events = [];
    this.sockets = new Set();
    this.calls = [];
    this.handlers = {};
    this.assets = new Map();
    this.requests = [];
    this.features = ["network.v1", "relay.v1"];
    /** Other daemons this one relays to. */
    this.members = new Map();
  }

  emit(text, seq = this.events.length + 1) {
    const event = { seq, thread_id: "t", kind: "message", text };
    this.events.push(event);
    for (const socket of this.sockets) socket.event(event);
  }

  authorized(headers) {
    return this.tokens.has((headers.authorization ?? "").replace(/^Bearer /, ""));
  }

  /** `/relay/<id>/…` with this daemon's own token: the member's answer. Else this daemon's. */
  route(path, headers) {
    const match = /^\/relay\/([^/]+)\/(ws|http(\/.*))$/.exec(path);
    if (!match) return { daemon: this, path };
    const target = this.members.get(match[1]);
    if (!target || !this.tokens.has((headers["x-kybern-relay-auth"] ?? "").replace(/^Bearer /, ""))) return undefined;
    return { daemon: target, path: match[3] ?? "/ws" };
  }

  async http(method, path, headers, body) {
    const routed = this.route(path, headers);
    if (!routed) return { status: 401, headers: [], body: utf8("the relay needs a device token") };
    return routed.daemon.answer(method, routed.path, headers, body);
  }

  async answer(method, path, headers, body) {
    this.requests.push(`${method} ${path}`);
    const url = new URL(path, "http://daemon");
    const ok = (value) => ({ status: 200, headers: [["content-type", "application/json"]], body: utf8(json(value)) });
    if (url.pathname === "/.well-known/kybern/machine") {
      const at = new Date(this.world.clock.now()).toISOString();
      const message = wellKnownProofMessage({ nonce: url.searchParams.get("nonce"), machineId: this.id, at, host: headers.host });
      return ok({ machine_id: this.id, name: this.id, os: "linux", signing_key: this.signingKey, at, proof: toBase64(crypto.sign(message, this.signing.secret)) });
    }
    if (!this.authorized(headers)) return { status: 401, headers: [], body: utf8("unauthorized") };
    if (url.pathname === "/session") return ok({ ticket: "t" });
    if (url.pathname === "/assets" && method === "POST") {
      this.assets.set("uploaded", body);
      return ok({ id: "uploaded", name: headers["x-kybern-filename"], media_type: headers["content-type"], size: body.length });
    }
    const asset = this.assets.get(url.pathname.replace("/assets/", ""));
    if (!asset) return { status: 404, headers: [] };
    if (typeof asset === "function") return asset(headers);
    return { status: 200, headers: [["content-type", "image/png"], ["content-length", String(asset.length)]], body: asset };
  }

  /** One client WebSocket: `send` takes text to the client. */
  open(send, close) {
    const subscriptions = new Map();
    const socket = {
      event: (event) => {
        for (const id of subscriptions.keys()) send(json({ jsonrpc: "2.0", method: "event", params: { subscription_id: id, event } }));
      },
      close,
      message: async (text) => {
        const { id, method, params } = JSON.parse(text);
        this.calls.push([method, params]);
        const reply = (result) => send(json({ jsonrpc: "2.0", id, result }));
        if (method === "daemon.info") return reply({ version: "0.37.0", protocol_version: PROTOCOL_VERSION, environment_id: this.id, machine_id: this.id, hostname: this.id, os: "linux", features: this.features });
        if (method === "events.subscribe") {
          const subscription = `s${this.world.next++}`;
          const head = this.events.at(-1)?.seq ?? 0;
          reply({ subscription_id: subscription, head_seq: head, replay_ready: true });
          if (params.after_seq !== undefined)
            for (const event of this.events) if (event.seq > params.after_seq) send(json({ jsonrpc: "2.0", method: "event", params: { subscription_id: subscription, event } }));
          send(json({ jsonrpc: "2.0", method: "events.ready", params: { subscription_id: subscription, head_seq: head } }));
          subscriptions.set(subscription, true);
          return;
        }
        if (method === "events.unsubscribe") { subscriptions.delete(params.subscription_id); return reply({}); }
        if (method === "projects.list") return reply({ projects: [] });
        if (method === "threads.list") return reply({ threads: [] });
        const handler = this.handlers[method];
        if (handler) return reply(await handler(params));
        send(json({ jsonrpc: "2.0", id, error: { code: -32601, message: `no ${method}` } }));
      },
      gone: () => this.sockets.delete(socket),
    };
    this.sockets.add(socket);
    return socket;
  }

  /** A direct address of this daemon. */
  async listenDirect(options = {}) {
    const direct = await listen(
      async (request, body) => {
        if (options.hold) await options.hold;
        return this.http(request.method, request.url, request.headers, new Uint8Array(body));
      },
      (request, socket) => {
        const routed = this.route(request.url, request.headers);
        if (!routed || !routed.daemon.authorized(request.headers)) return void socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
        const ws = accept(request, socket);
        const client = routed.daemon.open((text) => ws.send(text), () => ws.close());
        ws.onmessage = (text) => void client.message(text);
        ws.onclose = () => client.gone();
      },
    );
    this.world.closers.push(direct.close);
    return direct;
  }
}

// ---- the computer's side of Connect ----

export class TestHost {
  constructor(world, daemon) {
    this.world = world;
    this.daemon = daemon;
    this.id = daemon.id;
    this.keys = keyPair(crypto);
    this.channels = new Map();
    this.sessions = [];
    this.messages = { in: 0, out: 0 };
    this.approval = undefined;
  }
  /** As the directory lists it. */
  entry(over = {}) {
    return {
      id: this.id, name: this.id, os: "linux", signing_key: this.daemon.signingKey, connect_key: toBase64(this.keys.publicKey),
      cert: toBase64(crypto.sign(nulJoined("kybern-connect-key-v1", this.id, this.keys.publicKey), this.daemon.signing.secret)),
      added_at: "", last_active_at: "", online: true, ...over,
    };
  }
  /** Connect to the service: as `kybernd` does when it starts. */
  link() {
    this.channels = new Map();
    const sink = this.world.linkHost(this, {
      open: (ch, peer) => this.channels.set(ch, { ch, peer }),
      close: (ch) => { this.channels.get(ch)?.channel?.close(); this.channels.delete(ch); },
      message: (ch, bytes) => void this.read(ch, bytes),
    });
    this.sink = sink;
  }
  unlink() {
    for (const { channel } of this.channels.values()) channel?.close();
    this.channels = new Map();
    this.world.unlinkHost(this);
  }

  async read(ch, bytes) {
    this.messages.in++;
    const entry = this.channels.get(ch);
    if (!entry) return;
    if (entry.channel) return entry.channel.receive(bytes);
    if (entry.early) return void entry.early.push(bytes);
    entry.early = [];
    const device = this.world.account.devices.find((each) => each.id === entry.peer.id);
    const handshake = new HostHandshake({ crypto, prologue: connectPrologue(this.id, entry.peer.id), static: this.keys });
    let hello;
    try {
      hello = await handshake.read(bytes);
    } catch {
      return this.sink.end(ch, 4007);
    }
    const known = device && device.connect_key === toBase64(hello.peerStatic);
    const { message, keys } = await handshake.write(utf8(json(known ? { v: 1 } : { v: 1, error: "unknown_peer" })));
    this.hello = JSON.parse(fromUtf8(hello.payload));
    this.messages.out++;
    this.sink.send(ch, message);
    if (!known) return;
    entry.channel = new Channel({ keys, clock: this.world.clock, send: (out) => { this.messages.out++; this.sink.send(ch, out); }, onOpen: (stream, open) => this.serve(entry, stream, open) });
    for (const waiting of entry.early) entry.channel.receive(waiting);
  }

  serve(entry, stream, open) {
    const headers = Object.fromEntries(open.headers.map(([name, value]) => [name.toLowerCase(), value]));
    this.opened = (this.opened ?? []).concat(`${open.kind} ${open.path}`);
    if (open.kind === "ws") {
      const routed = this.daemon.route(open.path, headers);
      if (!routed || !routed.daemon.authorized(headers)) return void stream.reset(this.refuseWith ?? "401");
      const client = routed.daemon.open((text) => stream.text(text), () => stream.end());
      return { onText: (body) => { stream.consumed(body.length); void client.message(fromUtf8(body)); }, onEnd: () => client.gone(), onReset: () => client.gone() };
    }
    const parts = [];
    let over = false;
    return {
      onBinary: (body) => { parts.push(body.slice()); stream.consumed(body.length); },
      onReset: (code) => { over = true; this.lastReset = code; },
      onEnd: () => void (async () => {
        const answer = (await this.session(open, entry.peer, concat(...parts))) ?? (await this.daemon.http(open.method, open.path, headers, concat(...parts)));
        if (over) return;
        stream.head({ status: answer.status, headers: answer.headers ?? [] });
        const body = answer.body ?? new Uint8Array(0);
        for (let at = 0; at < body.length && !over; at += 256 * 1024) { stream.binary(body.subarray(at, at + 256 * 1024)); await stream.room(); }
        stream.end();
      })(),
    };
  }

  async session(open, peer, body) {
    const grant = () => {
      const token = `token-${this.id}-${this.world.next++}`;
      this.daemon.tokens.add(token);
      return { status: 200, headers: [], body: utf8(json({ token, scopes: [], machine_id: this.id })) };
    };
    if (open.path === "/connect/session") {
      this.sessions.push(JSON.parse(fromUtf8(body)));
      if (!this.approval || this.approval.allowed || (this.hello.invite && this.hello.invite === this.secret)) return grant();
      return { status: 202, headers: [], body: utf8(json({ waiting: true, code: "1234" })) };
    }
    if (open.path === "/connect/session/wait") {
      const allowed = await new Promise((resolve) => (this.approval.decide = resolve));
      this.approval.allowed = allowed;
      return allowed ? grant() : { status: 403, headers: [], body: utf8(json({ code: "refused" })) };
    }
    return undefined;
  }
}

// ---- the service ----

export class TestWorld {
  clock = manualClock();
  next = 1;
  closers = [];
  hosts = new Map();
  rooms = new Map();
  /** Everything the service forwarded, in both directions. */
  forwarded = [];
  calls = [];
  tickets = new Map();
  invites = new Map();
  logins = new Map();
  pings = 0;
  dials = 0;
  revision = 1;
  account = { account: { id: "4711", login: "ada" }, machines: [], devices: [] };
  refuse = undefined;

  async start() {
    const service = await listen((request, body) => this.api(request, body), (request, socket) => this.upgrade(request, socket));
    this.base = service.base;
    this.closers.push(service.close);
    return this;
  }
  async stop() {
    for (const close of this.closers.splice(0).reverse()) await close();
  }

  /** Runs the clock a few milliseconds per turn of the event loop until `condition`: real sockets, no waiting. */
  async until(condition, what = "the condition") {
    const deadline = Date.now() + Number(process.env.CONNECT_PATIENCE_MS ?? 20_000);
    while (!(await condition())) {
      if (Date.now() > deadline) throw new Error(`gave up waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 1));
      await this.clock.advance(5);
    }
  }
  /** A longer time goes by, with room for a ping to be answered on the way. */
  async pass(ms) {
    for (let left = ms; left > 0; left -= 8_000) {
      await this.clock.advance(Math.min(left, 8_000));
      await this.settle(10);
    }
  }
  /** Lets what is under way finish. */
  async settle(ms = 400) {
    const end = this.clock.now() + ms;
    await this.until(() => this.clock.now() >= end);
  }

  // computers and accounts

  daemon(id) {
    const daemon = new TestDaemon(this, id);
    const host = new TestHost(this, daemon);
    this.hosts.set(id, host);
    return { daemon, host };
  }
  /** A computer that signed in and is connected. */
  machine(id) {
    const made = this.daemon(id);
    this.account.machines.push(made.host.entry());
    made.host.link();
    return made;
  }
  directory() {
    return { revision: this.revision, ...this.account };
  }

  // the api

  api(request, body) {
    const call = `${request.method} ${request.url}`;
    this.calls.push(call);
    const ok = (value) => ({ status: 200, headers: [["content-type", "application/json"]], body: json(value) });
    const error = (code, status = 400) => ({ status, body: json({ error: { code } }) });
    const data = body.length ? JSON.parse(body.toString()) : undefined;
    if (request.url === "/v1/logins") {
      const login = { login_id: `login-${this.next++}`, secret: toHex(randomBytes(8)), url: `${this.base}/login/x`, code: "ABCD-EFGH", expires_at: new Date(this.clock.now() + 600_000).toISOString(), join: data };
      this.logins.set(login.login_id, { ...login, sockets: new Set() });
      const { join: _, ...answer } = login;
      return ok(answer);
    }
    if (request.method === "DELETE" && request.url.startsWith("/v1/logins/")) return ok({});
    if (request.url === "/v1/invites/redeem") {
      if (!this.invites.delete(data.invite)) return error("used", 409);
      const refused = this.join(data.join);
      return refused ? error(refused, 409) : ok({ account: this.account.account, directory: this.directory() });
    }
    const caller = this.caller(request, body);
    if (!caller) return error("unauthorized", 401);
    if (this.refuse) return error(this.refuse, 401);
    if (request.url === "/v1/directory") return ok(this.directory());
    if (request.url === "/v1/tickets") {
      if (!this.account.machines.some((machine) => machine.id === data.host)) return error("not_found", 404);
      const ticket = `ticket-${this.next++}`;
      this.tickets.set(ticket, { host: data.host, peer: { kind: "device", id: caller } });
      return ok({ url: `${this.base.replace("http", "ws")}/v1/relay`, ticket });
    }
    const removal = /^\/v1\/(machine|device)s\/(.+)$/.exec(request.url);
    if (request.method === "DELETE" && removal) {
      this.remove(removal[1], removal[2]);
      return ok({});
    }
    if (request.method === "DELETE" && request.url === "/v1/account") {
      this.account = { ...this.account, machines: [], devices: [] };
      return ok({});
    }
    return error("not_found", 404);
  }
  join(join) {
    const connect = fromBase64(join.connect_key);
    if (!crypto.verify(fromBase64(join.proof), nulJoined("kybern-connect-join-v1", join.kind, join.id, connect), fromBase64(join.signing_key))) return "bad_request";
    const known = this.account.devices.find((device) => device.id === join.id);
    if (known && known.signing_key !== join.signing_key) return "id_taken";
    const { kind: _k, proof: _p, ...device } = join;
    if (!known) this.account.devices.push({ ...device, added_at: "", last_active_at: "" });
    this.revision++;
    return undefined;
  }
  caller(request, body) {
    const match = /^Kybern1 (\d+)\.(.+)\.(\d+)\.([\w-]+)$/.exec(request.headers.authorization ?? "");
    const device = match && this.account.devices.find((each) => each.id === match[2]);
    if (!device || match[1] !== this.account.account.id || Math.abs(this.clock.now() / 1000 - Number(match[3])) > 60) return undefined;
    const message = utf8(`kybern-connect-api-v1\0${request.method}\n${request.url}\n${match[3]}\n${createHash("sha256").update(body).digest("hex")}`);
    return crypto.verify(fromBase64Url(match[4]), message, fromBase64(device.signing_key)) ? device.id : undefined;
  }
  finishLogin(id, answer) {
    const login = this.logins.get(id);
    login.done = answer ?? (this.join(login.join) ? { t: "failed", code: "id_taken" } : { t: "done", account: this.account.account, directory: this.directory() });
    for (const socket of login.sockets) socket.send(json(login.done));
  }
  remove(kind, id) {
    const list = kind === "machine" ? "machines" : "devices";
    this.account = { ...this.account, [list]: this.account[list].filter((each) => each.id !== id) };
    this.revision++;
    for (const [host, room] of this.rooms) for (const peer of [...room.peers.values()]) if (kind === "machine" ? host === id : peer.peer.id === id) peer.ws.close(kind === "machine" ? 1001 : 4003);
  }

  // the rooms

  room(id) {
    if (!this.rooms.has(id)) this.rooms.set(id, { peers: new Map(), host: undefined });
    return this.rooms.get(id);
  }
  upgrade(request, socket) {
    const protocols = (request.headers["sec-websocket-protocol"] ?? "").split(/,\s*/);
    const wait = /^\/v1\/logins\/([^/]+)\/wait$/.exec(request.url);
    if (wait) {
      const login = this.logins.get(wait[1]);
      if (request.headers.authorization !== `Bearer ${login?.secret}`) return void socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      const ws = accept(request, socket, protocols[0]);
      login.sockets.add(ws);
      ws.onclose = () => login.sockets.delete(ws);
      if (login.done) ws.send(json(login.done));
      return;
    }
    const ticket = this.tickets.get(protocols[1]?.replace("ticket.", ""));
    if (request.url !== "/v1/relay" || protocols[0] !== "kybern.connect.v1" || !ticket) return void socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    this.tickets.delete(protocols[1].replace("ticket.", ""));
    this.dials++;
    const ws = accept(request, socket, protocols[0]);
    const room = this.room(ticket.host);
    const ch = this.next++;
    const peer = { ws, peer: ticket.peer, ch };
    room.peers.set(ch, peer);
    ws.onmessage = (data) => {
      if (data === "p") { this.pings++; return ws.send("q"); }
      if (typeof data === "string") return ws.close(4007);
      this.forwarded.push(data);
      room.host?.message(peer.ch, this.tamper?.(data) ?? data);
    };
    ws.onclose = () => { room.peers.delete(peer.ch); room.host?.close(peer.ch); };
    if (this.closeWith) return ws.close(this.closeWith);
    this.greet(room, peer);
  }
  greet(room, peer) {
    if (!room.host) return peer.ws.send(json({ t: "waiting" }));
    room.host.open(peer.ch, peer.peer);
    peer.ws.send(json({ t: "ready" }));
  }
  linkHost(host, events) {
    const room = this.room(host.id);
    room.host = events;
    // A channel number is never used twice on a link, and every link starts its channels anew.
    for (const peer of [...room.peers.values()]) {
      room.peers.delete(peer.ch);
      peer.ch = this.next++;
      room.peers.set(peer.ch, peer);
      this.greet(room, peer);
    }
    return {
      send: (ch, bytes) => { this.forwarded.push(bytes); room.peers.get(ch)?.ws.send(bytes); },
      end: (ch, code) => room.peers.get(ch)?.ws.close(code),
    };
  }
  unlinkHost(host) {
    const room = this.room(host.id);
    room.host = undefined;
    for (const peer of room.peers.values()) peer.ws.send(json({ t: "waiting" }));
  }
  /** Every peer's socket closes with `code`, or just goes away. */
  dropPeers(code) {
    for (const room of this.rooms.values()) for (const peer of [...room.peers.values()]) code ? peer.ws.close(code) : peer.ws.cut();
  }

  // the phone

  /** A phone: its Connect client and its machine set. `joined` puts it on the account without the sign-in. */
  async phone({ id = "phone-1", joined = true, records = [], credentials = {}, ...options } = {}) {
    const files = { keys: null, account: null };
    const storage = { readKeys: async () => files.keys, writeKeys: async (text) => void (files.keys = text), readAccount: async () => files.account, writeAccount: async (text) => void (files.account = text) };
    const connect = new ConnectClient({
      storage, crypto, clock: this.clock, device: { id: () => id, name: "Pixel", os: "android" },
      socket: (url, protocols, headers) => new WebSocket(url, { protocols, headers }),
      random: () => 1,
    });
    if (joined) {
      this.invites.set("invite-12345", true);
      const [machine] = this.account.machines;
      await connect.redeem({ service: this.base, invite: "invite-12345", secret: "secret-12345", machineId: machine.id, name: machine.id, signingKey: machine.signing_key });
    }
    const store = memoryStore(records);
    const creds = memoryCredentials(credentials);
    const nativeSocket = (url, token, headers) => new WebSocket(url, { headers: { ...headers, Authorization: `Bearer ${token}` } });
    const set = new MachineSet({
      store, credentials: creds, deviceId: id, clock: this.clock, connect, socket: nativeSocket,
      verifyProof: ({ signingKey, proof, message }) => crypto.verify(fromBase64(proof), message, fromBase64(signingKey)),
      transport: { nonce: () => randomNonce() }, ...options,
    });
    this.closers.push(async () => { set.dispose(); connect.dispose(); });
    return { connect, set, store, creds, files };
  }
}

/** The event numbers a subscription on `machineId` heard, in order. */
export function follow(set, machineId) {
  const heard = [];
  set.handleFor(machineId).subscribeEvents({}, (event) => heard.push(event.seq));
  return heard;
}
