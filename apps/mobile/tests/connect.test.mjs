// Kybern Connect on the phone: the channel on @noble, and the runtime working through a machine it only reaches that way.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { nativeModuleSource, seedSecure } from "./native-mocks.mjs";
import { checkFixture, checkVector, fixtureFiles, vectors } from "../../../packages/kybern-client/tests/connect-fixtures.mjs";
import { TestWorld } from "../../../packages/kybern-client/tests/connect-world.mjs";
import { nodeCrypto } from "../../../packages/kybern-client/tests/connect-crypto.mjs";

seedSecure({});
registerHooks({ resolve(specifier, context, next) {
  const source = nativeModuleSource(specifier);
  if (source) return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
  const url = specifier.startsWith(".") && context.parentURL ? new URL(specifier, context.parentURL) : null;
  if (url?.protocol === "file:" && !/\.[a-z]+$/i.test(url.pathname) && existsSync(fileURLToPath(url) + ".ts")) return { shortCircuit: true, url: url.href + ".ts" };
  return next(specifier, context);
} });
const { nobleConnectCrypto } = await import("../src/machines/connectCrypto.ts");
const { connectStorage } = await import("../src/machines/connectStorage.ts");
const runtime = await import("../src/state/runtime.ts");
const { uploadAsset, assetSource } = await import("../src/state/machineRequests.ts");

const noble = nobleConnectCrypto(nodeCrypto.random);

test("the published Noise vectors and both sides' fixtures, on @noble", async () => {
  for (const vector of vectors) await checkVector(noble, vector);
  assert.ok(fixtureFiles.length);
  for (const { url } of fixtureFiles) for (const fixture of JSON.parse(readFileSync(url, "utf8")).cases) await checkFixture(noble, fixture);
});

test("signatures and refusals agree with Node's crypto", () => {
  const seed = new Uint8Array(32).fill(3), message = new TextEncoder().encode("hello");
  const signature = noble.sign(message, seed), key = noble.ed25519PublicKey(seed);
  assert.deepEqual(signature, nodeCrypto.sign(message, seed));
  assert.ok(nodeCrypto.verify(signature, message, key) && noble.verify(signature, message, key));
  signature[0] ^= 1;
  assert.equal(noble.verify(signature, message, key), false);
  assert.throws(() => noble.x25519(seed, new Uint8Array(32)), "a key of low order");
  const sealed = noble.seal(seed, new Uint8Array(12), message, message);
  assert.throws(() => noble.open(seed, new Uint8Array(12), new Uint8Array(0), sealed));
});

test("keys the secure store did not keep are an error", async () => {
  const storage = connectStorage({ get: async () => null, set: async () => {}, delete: async () => {} }, { read: () => null, write: () => {} });
  await assert.rejects(storage.writeKeys("keys"), /did not keep/);
});

test("a phone that only scanned a link works through the machine, sends it a file, and is quiet in the background", async (t) => {
  const world = new TestWorld();
  world.clock = { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (timer) => clearTimeout(timer), advance: async () => {} };
  await world.start();
  const { daemon, host } = world.machine("studio");
  Object.assign(daemon.handlers, {
    "projects.list": () => ({ projects: [] }),
    "approvals.list": () => ({ approvals: [] }),
    "queue.list": () => ({ messages: [] }),
    "providers.list": () => ({ providers: [] }),
    "settings.get": () => ({ default_provider: "codex", providers: {} }),
  });
  t.after(async () => {
    runtime.connect(null);
    runtime.resetMachineHub();
    await world.stop();
  });
  await runtime.boot();
  assert.equal(runtime.getState().activeId, null);
  world.invites.set("invite-12345", true);
  await runtime.phoneConnect().redeem({ service: world.base, invite: "invite-12345", secret: "secret-12345", machineId: "studio", name: "studio", signingKey: daemon.signingKey });
  await world.until(() => runtime.getState().status === "open", "the phone's own connection");
  assert.equal(runtime.getState().activeId, "studio");
  assert.equal(globalThis.__secure.get("kybern.ink.token.studio")?.startsWith("token-studio"), true, "the token is kept for direct addresses too");
  const seen = [];
  t.after(runtime.onThreadEvent((event) => seen.push(event.seq)));
  await world.until(() => daemon.calls.some(([method]) => method === "events.subscribe"));
  daemon.emit("one");
  await world.until(() => seen.length === 1);

  // A file goes up through the channel, and pictures are named by an address only the channel knows.
  const file = new Blob([new Uint8Array(300_000).fill(5)]);
  const asset = await uploadAsset(file, { name: "pic.png", mimeType: "image/png" }, { machineId: "studio" });
  assert.equal(asset.size, 300_000);
  assert.equal(daemon.assets.get("uploaded").length, 300_000);
  const source = assetSource("uploaded", { machineId: "studio" });
  assert.equal(source.uri, "connect://studio/assets/uploaded");
  const picture = await runtime.phoneConnect().fetch(source.uri, { headers: source.headers });
  assert.equal((await picture.bytes()).length, 300_000);
  await assert.rejects(uploadAsset({ size: 30 * 1024 * 1024, arrayBuffer: () => assert.fail("read") }, { name: "big.mov" }, { machineId: "studio" }), { code: "file_too_big" });

  runtime.phoneConnect().suspend();
  await world.until(() => world.rooms.get("studio").peers.size === 0);
  daemon.emit("two");
  runtime.phoneConnect().resume();
  void runtime.currentClient()?.checkConnection({ resume: true });
  await world.until(() => seen.length === 2, "the event it missed");
  assert.deepEqual(seen, [1, 2]);
  assert.equal(host.sessions.length, 1);

  await runtime.phoneConnect().signOut();
  await world.until(() => runtime.getState().activeId === null, "signed out");
  assert.deepEqual(runtime.getState().environments, []);
});
