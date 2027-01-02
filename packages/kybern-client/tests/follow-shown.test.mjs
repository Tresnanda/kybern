// What a client asks a machine for on a route that counts messages: the threads on screen in full, lists for the rest.
import assert from "node:assert/strict";
import test from "node:test";
import { KybernClient } from "../src/client.ts";
import { MachineClientProxy } from "../src/machineClient.ts";
import { EVENTS_FOLLOW_FEATURE, PROTOCOL_VERSION } from "../src/types.ts";
import { trackClients, until } from "./clients.mjs";

const track = trackClients();

/** A client and the calls its daemon got. `hold` keeps answers back until it is called. */
function connected({ features = [EVENTS_FOLLOW_FEATURE], onlyShown = true } = {}) {
  const calls = [];
  const sockets = [];
  let held;
  const client = track(new KybernClient({ url: "ws://127.0.0.1:1/ws", token: "t" }, {
    onlyShown,
    createSocket: () => {
      const socket = {
        readyState: 1,
        close() {},
        tell: (value) => socket.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", ...value }) }),
        send(text) {
          const { id, method, params } = JSON.parse(text);
          calls.push([method, params]);
          const results = { "daemon.info": { protocol_version: PROTOCOL_VERSION, environment_id: "env", features }, "events.subscribe": { subscription_id: `s${calls.length}`, head_seq: 5, replay_ready: true }, "events.follow": { head_seq: 5 } };
          const answer = () => {
            socket.tell({ id, result: results[method] ?? {} });
            if (method === "events.subscribe") socket.tell({ method: "events.ready", params: { subscription_id: results[method].subscription_id, head_seq: 5 } });
          };
          if (held && method !== "daemon.info") held.push(answer);
          else queueMicrotask(answer);
        },
      };
      sockets.push(socket);
      queueMicrotask(() => socket.onopen?.());
      return socket;
    },
  }));
  const asked = (method) => calls.filter(([name]) => name === method).map(([, params]) => params);
  return { client, calls, sockets, asked, hold: () => (held = []), release: () => { const answers = held; held = undefined; for (const answer of answers) answer(); } };
}
const heard = (client, calls = []) => {
  client.subscribeEvents({}, () => {}, () => calls.push("subscribed"), () => calls.push("ready"));
  return calls;
};

test("a thread that is opened is asked for before it is read, and quietly", async () => {
  const { client, calls, asked } = connected();
  client.showThreads([]);
  const told = heard(client);
  client.connect();
  await until(() => told.length === 2);
  assert.deepEqual(asked("events.subscribe")[0].follow, []);
  assert.equal(client.follows("a"), false);

  client.showThreads(["a"]);
  await client.call("threads.get", { thread_id: "a" });
  assert.deepEqual(calls.slice(-2).map(([method]) => method), ["events.follow", "threads.get"]);
  assert.deepEqual(asked("events.follow")[0].threads, ["a"]);
  assert.equal(client.follows("a"), true);
  client.showThreads(["a"]);
  await client.call("threads.get", { thread_id: "a" });
  assert.equal(asked("events.follow").length, 1, "nothing changed, so nothing is sent");
  assert.deepEqual(told, ["subscribed", "ready"], "its owner has no reason to read its lists again");
});

test("a thread opened while the subscription is on its way is asked for before the owner hears of it", async () => {
  const { client, calls, asked, hold, release } = connected();
  client.showThreads([]);
  client.connect();
  await until(() => client.status === "open");
  hold();
  client.subscribeEvents({}, () => {}, () => calls.push(["subscribed"]));
  client.showThreads(["a"]);
  release();
  await until(() => calls.at(-1)[0] === "subscribed");
  assert.deepEqual(calls.slice(-3).map(([name]) => name), ["events.subscribe", "events.follow", "subscribed"]);
  assert.deepEqual(asked("events.follow")[0].threads, ["a"]);
});

test("an app that says later what it shows is narrowed from then on", async () => {
  const { client, asked } = connected();
  const told = heard(client);
  client.connect();
  await until(() => told.length === 2);
  assert.equal("follow" in asked("events.subscribe")[0], false);
  assert.equal(client.follows("b"), true);
  client.showThreads(["a"]);
  await until(() => asked("events.subscribe").length === 2);
  assert.deepEqual([asked("events.subscribe")[1].follow, asked("events.subscribe")[1].after_seq], [["a"], 5]);
  assert.equal(asked("events.unsubscribe").length, 1);
  assert.equal(client.follows("b"), false);
});

for (const [what, options] of [["a direct route", { onlyShown: false }], ["an older daemon", { features: [] }]])
  test(`${what} sends everything, as ever`, async () => {
    const { client, asked } = connected(options);
    client.showThreads(["a"]);
    const told = heard(client);
    client.connect();
    await until(() => told.length === 2);
    client.showThreads(["b"]);
    await client.call("threads.list", {});
    assert.deepEqual(asked("events.subscribe"), [{}]);
    assert.equal(asked("events.follow").length, 0);
    assert.equal(client.follows("other"), true);
  });

test("a machine that changes its route keeps the threads shown", async () => {
  const [far, near] = [connected(), connected({ onlyShown: false })];
  const proxy = new MachineClientProxy("env");
  const told = heard(proxy);
  proxy.showThreads(["a"]);
  for (const { client } of [far, near]) {
    client.connect();
    await until(() => client.status === "open");
  }
  proxy.attach(far.client);
  await until(() => told.length === 2);
  assert.deepEqual([proxy.follows("a"), proxy.follows("b")], [true, false]);
  proxy.attach(near.client);
  await until(() => told.length === 4);
  assert.equal(proxy.follows("b"), true);
  assert.deepEqual(near.asked("events.subscribe"), [{ after_seq: 5 }]);
});
