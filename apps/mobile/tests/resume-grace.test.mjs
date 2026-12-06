import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
registerHooks({ resolve(specifier, context, next) {
  const url = specifier.startsWith(".") && context.parentURL ? new URL(specifier, context.parentURL) : null;
  if (url?.protocol === "file:" && !/\.[a-z]+$/i.test(url.pathname) && existsSync(fileURLToPath(url) + ".ts")) return { shortCircuit: true, url: url.href + ".ts" };
  return next(specifier, context);
} });
const { createReconnectGrace, RECONNECT_GRACE_MS, RECONNECT_WINDOW_MS } = await import("../src/state/reconnectGrace.ts");
const { homeReach } = await import("../src/state/homeReach.ts");
const { KybernClient } = await import("../../../packages/kybern-client/src/client.ts");
const { PROTOCOL_VERSION } = await import("../../../packages/kybern-client/src/types.ts");

function clock() {
  let now = 1_000_000;
  return { now: () => now, advance: (ms) => { now += ms; } };
}

test("a trip to the background never reads as offline: nothing, then a quiet line, then offline only if it stays away", () => {
  const time = clock();
  const grace = createReconnectGrace({ now: time.now });
  assert.equal(grace.observe("mac", { live: true }), "live");
  // Screenshots in another app: the socket died while the app was suspended.
  time.advance(60_000);
  grace.resumed();
  assert.equal(grace.observe("mac", { live: false }), "settling", "the first frame after the return shows nothing");
  assert.equal(grace.holding("mac"), true, "its lists stay as they were");
  assert.equal(grace.nextChange(), time.now() + RECONNECT_GRACE_MS);
  time.advance(RECONNECT_GRACE_MS - 1);
  assert.equal(grace.phase("mac"), "settling");
  // Back within the grace: the person never saw anything.
  assert.equal(grace.observe("mac", { live: true }), "live");
  assert.equal(grace.nextChange(), undefined);

  // A longer way back: the quiet line after the grace, the offline problem only after the reconnect window.
  time.advance(1_000);
  assert.equal(grace.observe("mac", { live: false }), "settling");
  time.advance(RECONNECT_GRACE_MS);
  assert.equal(grace.phase("mac"), "reconnecting");
  assert.equal(grace.holding("mac"), true);
  time.advance(RECONNECT_WINDOW_MS - RECONNECT_GRACE_MS);
  assert.equal(grace.phase("mac"), "offline");
  assert.equal(grace.holding("mac"), false, "an away machine's rows grey out");
  // The app comes back again: a fresh grace and a fresh attempt.
  grace.resumed();
  assert.equal(grace.phase("mac"), "settling");
});

test("every machine has its own grace, and one that cannot come back by itself skips it", () => {
  const time = clock();
  const grace = createReconnectGrace({ now: time.now });
  grace.observe("mac", { live: true });
  grace.observe("vps", { live: true });
  time.advance(10);
  grace.observe("vps", { live: false });
  grace.observe("mac", { live: false, final: true });
  assert.equal(grace.phase("vps"), "settling");
  assert.equal(grace.phase("mac"), "offline", "a revoked or paused machine says so at once");
  // Repeated observations of the same absence do not restart its grace.
  time.advance(RECONNECT_GRACE_MS);
  grace.observe("vps", { live: false });
  assert.equal(grace.phase("vps"), "reconnecting");
  // Before anything is known (a cold start), the machine is coming up, not offline.
  const fresh = createReconnectGrace({ now: time.now });
  assert.equal(fresh.phase("box"), "settling");
  assert.equal(fresh.observe("box", { live: false }), "settling");
  time.advance(RECONNECT_WINDOW_MS);
  assert.equal(fresh.phase("box"), "offline");
});

test("Home keeps working while the computer settles and says Reconnecting, not offline, after the grace", () => {
  const mac = [{ status: "offline", isLocal: true }];
  assert.deepEqual(homeReach("reconnecting", mac, "settling"), { connected: false, reachable: true });
  assert.deepEqual(homeReach("reconnecting", mac, "reconnecting"), { connected: false, reachable: false, reconnecting: true });
  assert.deepEqual(homeReach("reconnecting", mac, "offline"), { connected: false, reachable: false });
  assert.deepEqual(homeReach("idle", [], "settling"), { connected: false, reachable: false }, "nothing paired");
  assert.deepEqual(homeReach("open", mac, "live"), { connected: true, reachable: true });
});

class Socket {
  static all = [];
  readyState = 0;
  sent = [];
  answer = true;
  constructor() { Socket.all.push(this); }
  open() { this.readyState = 1; this.onopen?.(); }
  close() { this.readyState = 3; }
  drop() { this.close(); this.onclose?.({ code: 1006 }); }
  send(text) {
    const request = JSON.parse(text);
    this.sent.push(request);
    if (!this.answer) return;
    const result = request.method === "daemon.info" ? { protocol_version: PROTOCOL_VERSION, environment_id: "mac" } : {};
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) }));
  }
}
const tick = () => new Promise(setImmediate);

test("on resume a dropped connection reconnects at once instead of waiting out its backoff", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  Socket.all = [];
  const client = new KybernClient({ url: "ws://mac/ws", token: "t", environmentId: "mac" }, { createSocket: () => new Socket() });
  t.after(() => client.close());
  client.connect();
  await tick();
  Socket.all[0].open();
  await tick();
  assert.equal(client.status, "open");
  // Several failures while the app was in the background left a long backoff.
  for (let i = 0; i < 5; i++) {
    Socket.all.at(-1).drop();
    t.mock.timers.tick(20_000);
    await tick();
  }
  Socket.all.at(-1).drop();
  const before = Socket.all.length;
  assert.equal(client.status, "reconnecting");
  await client.checkConnection({ resume: true });
  await tick();
  assert.equal(Socket.all.length, before + 1, "a new socket opens now, not after the backoff");
  Socket.all.at(-1).open();
  await tick();
  assert.equal(client.status, "open");
});

test("on resume a socket that looks open but is dead is probed briefly and replaced at once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  Socket.all = [];
  const client = new KybernClient({ url: "ws://mac/ws", token: "t", environmentId: "mac" }, { createSocket: () => new Socket() });
  t.after(() => client.close());
  client.connect();
  await tick();
  Socket.all[0].open();
  await tick();
  // iOS keeps the socket object; the connection behind it is gone and nothing answers.
  Socket.all[0].answer = false;
  const probe = client.checkConnection({ resume: true });
  t.mock.timers.tick(3_000);
  await probe;
  t.mock.timers.tick(0);
  await tick();
  assert.equal(Socket.all.length, 2, "replaced after the short probe, not the heartbeat's 10 s, and without a backoff");
  Socket.all[1].open();
  await tick();
  assert.equal(client.status, "open");
});
