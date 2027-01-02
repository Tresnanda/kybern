// The machine set on Kybern Connect, against a small service and host over real sockets (`connect-world.mjs`).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { toBase64 } from "../src/connect/bytes.ts";
import { keyPair } from "../src/connect/noise.ts";
import { TestWorld, follow } from "./connect-world.mjs";
import { nodeCrypto } from "./connect-crypto.mjs";

const world = async (t) => {
  const made = await new TestWorld().start();
  t.after(() => made.stop());
  return made;
};
const online = (set, id) => () => set.connection(id)?.status === "online" && set.connection(id).client.status === "open";
const code = (set, id) => set.connection(id)?.error?.code;

// Each test has a service and a clock of its own, and mostly waits for its sockets: side by side they take seconds.
describe("the machine set on Connect", { concurrency: 8 }, () => {
test("a scanned link leads to the machine: its key is pinned, a token is kept, and the service read nothing", async (t) => {
  const w = await world(t);
  const { daemon, host } = w.machine("studio");
  host.approval = {};
  host.secret = "secret-12345";
  const { set, store, creds } = await w.phone();
  void set.ensureAll();
  await w.until(online(set, "studio"), "the machine online");
  const connection = set.connection("studio");
  assert.equal(connection.route.kind, "connect");
  assert.equal(connection.record.member, false, "the account never makes a machine a network member");
  assert.deepEqual(host.sessions, [{ device_id: "phone-1", label: "Pixel" }], "asked for a token once");
  assert.equal(host.hello.invite, "secret-12345", "the link's secret went inside the channel, so nobody had to allow it");
  const token = creds.tokens.get("studio");
  assert.ok(daemon.tokens.has(token));
  await set.flush();
  assert.equal(store.records[0].signingKey, daemon.signingKey);

  const heard = follow(set, "studio");
  await w.until(() => daemon.calls.some(([method]) => method === "events.subscribe"));
  daemon.emit("the-plaintext-marker");
  await w.until(() => heard.length === 1);
  const seen = Buffer.concat(w.forwarded).toString("latin1") + w.calls.join("\n");
  for (const secret of ["the-plaintext-marker", "daemon.info", "Bearer", token, "secret-12345"]) assert.ok(!seen.includes(secret), `the service saw ${secret}`);
});

test("the token of a computer paired at home never goes to whoever the account lists under its id", async (t) => {
  const w = await world(t);
  const { daemon, host } = w.machine("studio");
  host.approval = {};
  const sent = new Set();
  const authorized = daemon.authorized.bind(daemon);
  daemon.authorized = (headers) => { sent.add(headers.authorization); return authorized(headers); };
  const records = [{ machineId: "studio", name: "studio", member: false, routes: [{ kind: "direct_advertised", url: "http://127.0.0.1:1" }] }];
  const { set, store, creds } = await w.phone({ records, credentials: { studio: "from-pairing" } });
  void set.ensureAll();
  // It has to let this phone in first, and until then nothing says that its key is the right one.
  await w.until(() => code(set, "studio") === "waiting_for_approval", "the question");
  await set.flush();
  assert.equal(creds.tokens.get("studio"), "from-pairing");
  assert.equal(store.records[0].signingKey, undefined);
  await w.until(() => host.approval.decide);
  host.approval.decide(true);
  await w.until(online(set, "studio"), "the machine online");
  await set.flush();
  assert.equal(store.records[0].signingKey, daemon.signingKey);
  assert.ok(daemon.tokens.has(creds.tokens.get("studio")));
  assert.ok(sent.size > 0 && !sent.has("Bearer from-pairing"), [...sent].join());
});

test("a dropped socket comes back by itself, and no event is lost or heard twice", async (t) => {
  const w = await world(t);
  const { daemon } = w.machine("studio");
  const { set } = await w.phone();
  void set.ensureAll();
  await w.until(online(set, "studio"));
  const heard = follow(set, "studio");
  await w.until(() => daemon.calls.some(([method]) => method === "events.subscribe"));
  daemon.emit("one");
  await w.until(() => heard.length === 1);
  w.dropPeers();
  daemon.emit("two, while away");
  await w.until(() => set.connection("studio").client.status !== "open");
  daemon.emit("three, while away");
  await w.until(() => heard.length === 3, "the missed events");
  daemon.emit("four");
  await w.until(() => heard.length === 4);
  assert.deepEqual(heard, [1, 2, 3, 4]);
});

test("a machine that leaves is offline without anyone asking again, and catches up when it returns", async (t) => {
  const w = await world(t);
  const { daemon, host } = w.machine("studio");
  const { set } = await w.phone();
  void set.ensureAll();
  await w.until(online(set, "studio"));
  const heard = follow(set, "studio");
  await w.until(() => daemon.calls.some(([method]) => method === "events.subscribe"));
  daemon.emit("one");
  await w.until(() => heard.length === 1);

  host.unlink();
  await w.until(() => set.connection("studio").status === "offline", "offline");
  const before = { calls: w.calls.length, dials: w.dials, forwarded: w.forwarded.length };
  daemon.emit("two");
  // Ten minutes: the socket stays, nothing is asked for and nothing is sent but the free keep-alive.
  await w.pass(600_000);
  assert.deepEqual({ calls: w.calls.length, dials: w.dials, forwarded: w.forwarded.length }, before);
  assert.equal(w.rooms.get("studio").peers.size, 1, "the socket was kept");
  assert.ok(w.pings > 5);

  host.link();
  await w.until(() => heard.length === 2, "the event it missed");
  assert.deepEqual(heard, [1, 2]);
  assert.equal(set.connection("studio").status, "online");
  assert.equal(w.dials, before.dials, "on the same socket");
});

test("a new link replaces the channel: `ready` again starts a new handshake", async (t) => {
  const w = await world(t);
  const { daemon, host } = w.machine("studio");
  const { set } = await w.phone();
  void set.ensureAll();
  await w.until(online(set, "studio"));
  const heard = follow(set, "studio");
  await w.until(() => daemon.calls.some(([method]) => method === "events.subscribe"));
  daemon.emit("one");
  await w.until(() => heard.length === 1);
  host.link();
  daemon.emit("two");
  await w.until(() => heard.length === 2);
  assert.deepEqual(heard, [1, 2]);
  assert.equal(w.dials, 1);
});

test("the token works on a direct route: it moves there and back without losing its place", async (t) => {
  const w = await world(t);
  const { daemon } = w.machine("studio");
  const { set } = await w.phone();
  void set.ensureAll();
  await w.until(online(set, "studio"));
  const heard = follow(set, "studio");
  await w.until(() => daemon.calls.some(([method]) => method === "events.subscribe"));
  daemon.emit("one");
  await w.until(() => heard.length === 1);

  // Home again: the machine's own address answers.
  const direct = await daemon.listenDirect();
  void set.addMachine({ machineId: "studio", name: "studio", member: true, routes: [{ kind: "direct_advertised", url: direct.base }] });
  void set.networkChanged();
  await w.until(() => set.connection("studio").route?.kind === "direct_advertised", "the direct route");
  await w.until(online(set, "studio"));
  daemon.emit("two");
  await w.until(() => heard.length === 2);
  await w.until(() => w.rooms.get("studio").peers.size === 0, "the channel to close: nobody uses it");

  // Out of the house.
  await direct.close();
  daemon.emit("three");
  await w.until(() => set.connection("studio").route?.kind === "connect" && online(set, "studio")(), "Connect again");
  await w.until(() => heard.length === 3);
  assert.deepEqual(heard, [1, 2, 3]);
});

test("a direct route that answers within its head start is taken without dialing Connect", async (t) => {
  const w = await world(t);
  const { daemon } = w.machine("studio");
  daemon.tokens.add("saved");
  const direct = await daemon.listenDirect();
  const { set } = await w.phone({
    records: [{ machineId: "studio", name: "studio", member: true, signingKey: daemon.signingKey, routes: [{ kind: "direct_advertised", url: direct.base }] }],
    credentials: { studio: "saved" },
  });
  void set.ensureAll();
  await w.until(online(set, "studio"));
  assert.equal(set.connection("studio").route.kind, "direct_advertised");
  assert.equal(w.dials, 0);
});

test("a slow direct route loses the race and still takes over when it opens", async (t) => {
  const w = await world(t);
  const { daemon } = w.machine("studio");
  daemon.tokens.add("saved");
  let answer;
  const direct = await daemon.listenDirect({ hold: new Promise((resolve) => (answer = resolve)) });
  const { set } = await w.phone({
    records: [{ machineId: "studio", name: "studio", member: true, signingKey: daemon.signingKey, routes: [{ kind: "direct_advertised", url: direct.base }] }],
    credentials: { studio: "saved" },
  });
  void set.ensureAll();
  await w.until(() => set.connection("studio")?.route?.kind === "connect", "Connect first");
  answer();
  await w.until(() => set.connection("studio").route?.kind === "direct_advertised", "then the direct route");
  await w.until(() => w.rooms.get("studio").peers.size === 0);
});

test("with approval on, the phone waits with the code and is let in once", async (t) => {
  const w = await world(t);
  const { host } = w.machine("studio");
  host.approval = {};
  const { set } = await w.phone();
  void set.ensureAll();
  await w.until(() => code(set, "studio") === "waiting_for_approval", "the wait");
  assert.equal(set.connection("studio").error.approvalCode, "1234");
  await w.pass(120_000);
  assert.equal(host.sessions.length, 1, "nobody is asked twice");
  host.approval.decide(true);
  await w.until(online(set, "studio"));
});

test("a refusal stands until the person tries again", async (t) => {
  const w = await world(t);
  const { host } = w.machine("studio");
  host.approval = {};
  const { set, connect } = await w.phone();
  void set.ensureAll();
  await w.until(() => code(set, "studio") === "waiting_for_approval" && host.approval.decide);
  host.approval.decide(false);
  await w.until(() => code(set, "studio") === "approval_refused");
  await w.pass(60_000);
  assert.equal(host.sessions.length, 1);
  host.approval.allowed = true;
  connect.retry();
  await w.until(online(set, "studio"));
});

test("a changed key is refused, whoever vouches for it", async (t) => {
  const w = await world(t);
  const { daemon, host } = w.machine("studio");
  const { connect, set } = await w.phone();
  void set.ensureAll();
  await w.until(online(set, "studio"));
  const sessions = host.sessions.length;
  // Another computer under the same id, with a certificate of its own that holds.
  const other = w.daemon("studio");
  w.account.machines = [other.host.entry()];
  await connect.refresh();
  host.unlink();
  other.host.link();
  w.dropPeers();
  await w.until(() => code(set, "studio") === "key_changed", "the refusal");
  assert.equal(other.host.sessions.length, 0);
  assert.equal(other.host.opened, undefined, "nothing was opened on it");
  assert.equal(host.sessions.length, sessions);
  assert.equal(set.connection("studio").record.signingKey, daemon.signingKey);
});

test("a service that swaps the Connect key cannot listen in", async (t) => {
  const w = await world(t);
  const { host } = w.machine("studio");
  const spy = keyPair(nodeCrypto);
  // The certificate does not cover the key it hands out.
  w.account.machines = [host.entry({ connect_key: toBase64(spy.publicKey) })];
  const { set } = await w.phone();
  void set.ensureAll();
  await w.until(() => code(set, "studio") === "key_changed");
  assert.equal(w.dials, 0);
  assert.equal(host.sessions.length, 0);
});

test("a service that changes what it forwards ends the channel, and the client comes back", async (t) => {
  const w = await world(t);
  const { daemon } = w.machine("studio");
  const { set } = await w.phone();
  void set.ensureAll();
  await w.until(online(set, "studio"));
  const calls = daemon.calls.length;
  w.tamper = (bytes) => { const changed = bytes.slice(); changed[changed.length - 1] ^= 1; return changed; };
  const call = set.clientFor("studio").callRaw("projects.list", {}).then(() => "answered", () => "failed");
  await w.settle(200);
  assert.equal(daemon.calls.length, calls, "the machine did not act on it");
  w.tamper = undefined;
  w.dropPeers();
  assert.equal(await call, "failed");
  await w.until(online(set, "studio"));
});

for (const [close, expected] of [[4004, "connect_person_limit"], [4005, "connect_service_limit"], [4006, "connect_relay_off"]])
  test(`close ${close} stops dialing until the next day or a tap`, async (t) => {
    const w = await world(t);
    w.machine("studio");
    const { set, connect } = await w.phone();
    void set.ensureAll();
    await w.until(online(set, "studio"));
    w.closeWith = close;
    w.dropPeers(close);
    await w.until(() => code(set, "studio") === expected, expected);
    const midnight = Date.parse("2026-10-29T00:00:00Z");
    assert.equal(set.connection("studio").error.until, midnight);
    const dials = w.dials;
    await w.clock.advance(3 * 3_600_000);
    await w.settle();
    assert.equal(w.dials, dials, "nothing was dialed");
    connect.retry();
    await w.until(() => w.dials === dials + 1, "the tap's own try");
    await w.until(() => code(set, "studio") === expected);
    w.closeWith = undefined;
    await w.clock.advance(midnight - w.clock.now() + 61_000);
    await w.until(online(set, "studio"), "the next day");
  });

test("close 4003: a removed device never dials again by itself", async (t) => {
  const w = await world(t);
  w.machine("studio");
  const { set, connect } = await w.phone();
  void set.ensureAll();
  await w.until(online(set, "studio"));
  w.remove("device", "phone-1");
  await w.until(() => code(set, "studio") === "connect_removed");
  const { dials, calls } = { dials: w.dials, calls: w.calls.length };
  await w.clock.advance(26 * 3_600_000);
  await w.settle();
  connect.suspend();
  connect.resume();
  connect.retry();
  await w.settle();
  assert.equal(w.dials, dials);
  assert.equal(w.calls.length, calls, "and nothing was asked");
});

test("a phone removed while it was away learns it from its first call", async (t) => {
  const w = await world(t);
  w.machine("studio");
  const { set, connect } = await w.phone();
  void set.ensureAll();
  await w.until(online(set, "studio"));
  connect.suspend();
  await w.until(() => w.rooms.get("studio").peers.size === 0);
  w.remove("device", "phone-1");
  connect.resume();
  void set.networkChanged();
  await w.until(() => code(set, "studio") === "connect_removed");
  const calls = w.calls.length;
  await w.pass(60_000);
  assert.equal(w.calls.length, calls);
});

test("a phone whose clock is wrong says so, and goes on trying", async (t) => {
  const w = await world(t);
  w.machine("studio");
  const { set } = await w.phone();
  w.refuse = "expired";
  void set.ensureAll();
  await w.until(() => code(set, "studio") === "clock");
  w.refuse = undefined;
  await w.until(online(set, "studio"));
});

test("close 1001, the machine was removed: it leaves the list, the others stay", async (t) => {
  const w = await world(t);
  w.machine("studio");
  w.machine("mini");
  const { set } = await w.phone();
  void set.ensureAll();
  await w.until(() => online(set, "studio")() && online(set, "mini")());
  w.remove("machine", "studio");
  await w.until(() => set.connection("studio") === undefined, "studio gone");
  await w.until(online(set, "mini"));
});

for (const close of [4001, 4007, 4008, 1013])
  test(`close ${close} is tried again, each time later`, async (t) => {
    const w = await world(t);
    w.machine("studio");
    const { set } = await w.phone();
    void set.ensureAll();
    await w.until(online(set, "studio"));
    const at = [];
    w.closeWith = close;
    let dials = w.dials;
    w.dropPeers(close);
    await w.until(() => {
      if (w.dials > dials) { dials = w.dials; at.push(w.clock.now()); }
      return at.length === 3;
    });
    const gaps = at.slice(1).map((time, i) => time - at[i]);
    assert.ok(gaps[0] >= 1_900 && gaps[1] >= 3_900, `${gaps}`);
    w.closeWith = undefined;
    await w.until(online(set, "studio"));
  });

test("in the background the sockets close and nothing is dialed; back in front it catches up", async (t) => {
  const w = await world(t);
  const { daemon } = w.machine("studio");
  const { set, connect } = await w.phone();
  void set.ensureAll();
  await w.until(online(set, "studio"));
  const heard = follow(set, "studio");
  await w.until(() => daemon.calls.some(([method]) => method === "events.subscribe"));
  connect.suspend();
  await w.until(() => w.rooms.get("studio").peers.size === 0);
  const dials = w.dials;
  daemon.emit("one");
  await w.clock.advance(3_600_000);
  await w.settle();
  assert.equal(w.dials, dials);
  connect.resume();
  void set.networkChanged();
  await w.until(() => heard.length === 1);
  assert.deepEqual(heard, [1]);
});

test("one pairing reaches a member that isn't on Connect, through the one that is", async (t) => {
  const w = await world(t);
  const { daemon: studio, host } = w.machine("studio");
  const { daemon: mini } = w.daemon("mini");
  studio.members.set("mini", mini);
  const card = (daemon) => ({ machine_id: daemon.id, name: daemon.id, os: "linux", status: "online", signing_key: daemon.signingKey });
  studio.handlers["network.status"] = () => ({ enabled: true, self_machine: card(studio), members: [card(studio), card(mini)] });
  studio.handlers["network.routes"] = () => ({ routes: [] });
  studio.handlers["network.client_grant"] = () => { mini.tokens.add("granted"); return { token: "granted", scopes: [], routes: [] }; };
  const { set } = await w.phone();
  void set.ensureAll();
  await w.until(() => set.connection("mini")?.status === "relaying" && set.connection("mini").client.status === "open", "the member");
  const connection = set.connection("mini");
  assert.equal(connection.route.url, "connect://studio/relay/mini");
  assert.equal(connection.relayVia, "studio");
  assert.ok(host.opened.some((path) => path.startsWith("http /relay/mini/http/.well-known/kybern/machine")), "its identity was checked first");
  const heard = follow(set, "mini");
  await w.until(() => mini.calls.some(([method]) => method === "events.subscribe"));
  mini.emit("one");
  await w.until(() => heard.length === 1);
});

test("a machine first met over Connect gives its own addresses, and the phone moves to them", async (t) => {
  const w = await world(t);
  const { daemon } = w.machine("studio");
  const direct = await daemon.listenDirect();
  const card = { machine_id: "studio", name: "studio", os: "linux", status: "online", signing_key: daemon.signingKey };
  daemon.handlers["network.status"] = () => ({ enabled: true, self_machine: card, members: [card] });
  daemon.handlers["network.routes"] = () => ({ routes: [{ kind: "direct_advertised", url: direct.base }, { kind: "connect", url: "http://127.0.0.1:1/relay/studio", via: "studio" }] });
  const { set } = await w.phone({ probeIntervalMs: 5_000 });
  void set.ensureAll();
  await w.until(() => set.connection("studio")?.route?.kind === "direct_advertised", "its own address");
  assert.deepEqual(set.connection("studio").record.learned.map((route) => route.kind), ["direct_advertised"], "a desktop's own Connect route is no use here");
});

test("a token the machine no longer accepts is replaced over the channel", async (t) => {
  const w = await world(t);
  const { daemon, host } = w.machine("studio");
  const { set, creds } = await w.phone({ credentials: { studio: "revoked" } });
  void set.ensureAll();
  await w.until(online(set, "studio"));
  assert.equal(host.sessions.length, 1);
  assert.ok(daemon.tokens.has(creds.tokens.get("studio")));
});
});
