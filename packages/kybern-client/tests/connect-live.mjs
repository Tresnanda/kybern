// The machine set against the real service on this computer (workerd, with a pretend GitHub) instead of the small one the
// tests use. Not part of the suite, because it needs the service's dependencies:
//   (cd services/connect && pnpm install) && node --experimental-strip-types packages/kybern-client/tests/connect-live.mjs
import assert from "node:assert/strict";
import { startGithub } from "../../../services/connect/local/github.mjs";
import { start } from "../../../services/connect/local/workerd.mjs";
import { Browser, Member, Service } from "../../../services/connect/test/service.mjs";
import { nulJoined, toBase64 } from "../src/connect/bytes.ts";
import { nodeCrypto } from "./connect-crypto.mjs";
import { TestWorld, follow } from "./connect-world.mjs";

const github = await startGithub();
const served = await start({ vars: { GITHUB_BASE_URL: github.url, GITHUB_CLIENT_ID: "client", GITHUB_CLIENT_SECRET: "secret", TICKET_KEY: "k".repeat(40) } });
const service = Object.assign(new Service(), { github, url: served.url, sockets: [], sleep: async () => {} });
Object.defineProperty(service, "now", { get: () => Date.now() });

const world = new TestWorld();
world.clock = { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (timer) => clearTimeout(timer), advance: async () => {} };
world.base = served.url;
const { daemon, host } = world.daemon("studio");
const mac = new Member(service, "machine", "studio", "studio");
const entry = host.entry();

const step = (text) => console.log(`ok  ${text}`);
try {
  // The computer signs in and links, with the keys of the tests' host.
  mac.sign = (...parts) => Buffer.from(nodeCrypto.sign(new Uint8Array(Buffer.concat(parts.map((part) => Buffer.from(part)))), daemon.signing.secret));
  mac.join = () => ({ kind: "machine", id: "studio", name: "studio", os: "linux", signing_key: entry.signing_key, connect_key: entry.connect_key, cert: entry.cert, proof: toBase64(nodeCrypto.sign(nulJoined("kybern-connect-join-v1", "machine", "studio", host.keys.publicKey), daemon.signing.secret)) });
  assert.equal((await mac.signIn()).t, "done");
  step("the computer signed in");
  let link;
  const open = async () => {
    link = await mac.enter(await mac.ticket());
    host.channels = new Map();
    link.raw.removeAllListeners("message");
    link.raw.on("message", (data, binary) => {
      if (binary) return void host.read(data.readUInt32BE(0), new Uint8Array(data.subarray(4)));
      const message = JSON.parse(data.toString());
      if (message.t === "directory") world.account = message.directory;
      if (message.t === "open") host.channels.set(message.ch, { ch: message.ch, peer: message.peer });
      if (message.t === "close") { host.channels.get(message.ch)?.channel?.close(); host.channels.delete(message.ch); }
    });
    for (const waiting of link.inbox.splice(0)) if (waiting.t === "directory") world.account = waiting.directory;
  };
  host.sink = {
    send: (ch, bytes) => { const head = Buffer.alloc(4); head.writeUInt32BE(ch); link.raw.send(Buffer.concat([head, bytes])); },
    end: (ch, code) => link.raw.send(JSON.stringify({ t: "close", ch, code })),
  };
  await open();

  const { connect, set } = await world.phone({ joined: false });
  const signIn = await connect.signIn(served.url);
  const browser = new Browser(service);
  await browser.open(signIn.url);
  await browser.press();
  await signIn.done;
  assert.equal(connect.account.login, "mona");
  step("the phone signed in through the browser");

  void set.ensureAll();
  const online = () => set.connection("studio")?.status === "online" && set.connection("studio").client.status === "open";
  await world.until(online, "online");
  step("the machine is online over Connect, and gave a token");
  const heard = follow(set, "studio");
  await world.until(() => daemon.calls.some(([method]) => method === "events.subscribe"));
  daemon.emit("one");
  await world.until(() => heard.length === 1);
  step("an event arrives");

  daemon.assets.set("big", new Uint8Array(1024 * 1024).fill(9));
  const messages = host.messages.out;
  const started = performance.now();
  const body = await (await set.clientFor("studio").fetch("/assets/big")).arrayBuffer();
  assert.equal(body.byteLength, 1024 * 1024);
  step(`1 MiB in ${Math.round(performance.now() - started)} ms and ${host.messages.out - messages} relay messages`);

  await link.close();
  await world.until(() => set.connection("studio").status === "offline", "waiting");
  daemon.emit("two");
  await open();
  await world.until(() => heard.length === 2, "the event it missed");
  assert.deepEqual(heard, [1, 2]);
  step("the computer left and came back; nothing lost or repeated");

  connect.suspend();
  daemon.emit("three");
  connect.resume();
  void set.networkChanged();
  await world.until(() => heard.length === 3);
  assert.deepEqual(heard, [1, 2, 3]);
  step("background and back");

  await mac.call("DELETE", "/v1/devices/phone-1");
  await world.until(() => set.connection("studio").error?.code === "connect_removed", "removed");
  step("removed on the computer: the phone stops");
} finally {
  await world.stop();
  for (const socket of service.sockets) socket.raw.terminate();
  await served.stop();
  await github.stop();
}
process.exit(0);
