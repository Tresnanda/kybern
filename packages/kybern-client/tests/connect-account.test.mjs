// Signing in, and what this device keeps of its account.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { ConnectClient } from "../src/connect/connect.ts";
import { TestWorld } from "./connect-world.mjs";
import { nodeCrypto } from "./connect-crypto.mjs";
import { toBase64 } from "../src/connect/bytes.ts";

const world = async (t) => {
  const made = await new TestWorld().start();
  t.after(() => made.stop());
  return made;
};
const settled = (promise) => {
  const state = {};
  promise.then(() => (state.done = true), (error) => (state.error = error.code));
  return state;
};

describe("the account", { concurrency: 8 }, () => {
test("sign in with a link, in a browser that takes the app's place meanwhile", async (t) => {
  const w = await world(t);
  w.machine("studio");
  const { connect, files } = await w.phone({ joined: false });
  const signIn = await connect.signIn(w.base);
  assert.equal(signIn.code, "ABCD-EFGH");
  const state = settled(signIn.done);
  const login = [...w.logins.values()][0];
  await w.until(() => login.sockets.size === 1);
  // The phone drops the socket in the background; the answer waits for it.
  connect.suspend();
  for (const socket of login.sockets) socket.cut();
  w.finishLogin(login.login_id);
  connect.resume();
  await w.until(() => state.done, "the sign-in");
  assert.equal(connect.account.login, "ada");
  assert.deepEqual(connect.machines().map((machine) => machine.id), ["studio"]);
  assert.ok(!files.account.includes(JSON.parse(files.keys).signing), "the secrets are only in the secure store");
});

test("a failed, expired or cancelled sign-in says which", async (t) => {
  const w = await world(t);
  const { connect } = await w.phone({ joined: false });
  const failed = settled((await connect.signIn(w.base)).done);
  w.finishLogin([...w.logins.keys()].at(-1), { t: "failed", code: "too_many_devices" });
  await w.until(() => failed.error);
  const expired = settled((await connect.signIn(w.base)).done);
  await w.pass(11 * 60_000);
  const signIn = await connect.signIn(w.base);
  const cancelled = settled(signIn.done);
  signIn.cancel();
  await w.until(() => cancelled.error && w.calls.some((call) => call.startsWith("DELETE /v1/logins/")));
  assert.deepEqual([failed.error, expired.error, cancelled.error], ["too_many_devices", "expired", "cancelled"]);
  assert.equal(connect.account, undefined);
});

test("the next launch is signed in with the same keys; an invite works once", async (t) => {
  const w = await world(t);
  const { daemon } = w.machine("studio");
  const { connect, files } = await w.phone();
  const keys = files.keys;
  const again = new ConnectClient({ storage: { readKeys: async () => files.keys, writeKeys: () => assert.fail("keys are made once"), readAccount: async () => files.account, writeAccount: async () => {} }, crypto: nodeCrypto, clock: w.clock, device: { id: () => "other", name: "Pixel", os: "android" }, socket: () => assert.fail() });
  assert.equal(again.machines(), undefined, "not known before it was read");
  await again.load();
  assert.deepEqual(again.machines().map((machine) => machine.id), ["studio"]);
  assert.equal(again.deviceId, "phone-1");
  assert.equal(files.keys, keys);
  again.dispose();
  const link = { service: w.base, invite: "invite-12345", secret: "secret-12345", machineId: "studio", name: "studio", signingKey: daemon.signingKey };
  await assert.rejects(connect.redeem(link), { code: "used" });
  await assert.rejects(connect.redeem({ ...link, service: "https://elsewhere.example" }), /Sign out before/);
});

test("signing out takes the device off the account, and its machines off the list", async (t) => {
  const w = await world(t);
  w.machine("studio");
  const { connect, set, files } = await w.phone();
  void set.ensureAll();
  await w.until(() => set.connection("studio")?.status === "online");
  await connect.signOut();
  await w.until(() => set.connections().length === 0);
  assert.deepEqual(w.account.devices, []);
  assert.equal(files.account, null);
  await w.until(() => w.rooms.get("studio").peers.size === 0);
});

test("a directory from someone else's account is not taken", async (t) => {
  const w = await world(t);
  w.machine("studio");
  const { connect } = await w.phone();
  w.account = { ...w.account, account: { id: "4711", login: "ada" } };
  const honest = w.directory.bind(w);
  w.directory = () => ({ ...honest(), account: { id: "666", login: "eve" }, machines: [] });
  await assert.rejects(connect.refresh(), { code: "offline" });
  assert.equal(connect.machines().length, 1);
});
});

test("a link of another account changes nothing on a phone that is signed in", async (t) => {
  const w = await world(t);
  w.machine("studio");
  const { connect, files } = await w.phone();
  const [before, mine] = [files.account, w.account];
  w.account = { account: { id: "666", login: "eve" }, machines: [], devices: [] };
  w.machine("eves");
  w.invites.set("invite-eve-1", true);
  const link = { service: w.base, invite: "invite-eve-1", secret: "secret-12345", machineId: "eves", name: "eves", signingKey: w.account.machines[0].signing_key };
  await assert.rejects(connect.redeem(link), /Sign out before/);
  assert.equal(files.account, before);
  assert.equal(connect.account.login, "ada");
  assert.deepEqual(w.account.devices, [], "and it is off the other account again");
  w.account = mine;
  await connect.refresh();
});

describe("the key in a scanned link", { concurrency: 8 }, () => {
const LINK = { invite: "invite-12345", secret: "secret-12345", machineId: "studio", name: "studio" };
const key = (byte) => toBase64(new Uint8Array(32).fill(byte));

test("is the only one the link's secret goes to, whatever the service lists later", async (t) => {
  const w = await world(t);
  // A computer of the service's own making, under the name of the one whose code was scanned.
  const { host } = w.machine("studio");
  const forged = w.account.machines;
  w.account.machines = [];
  w.invites.set("invite-12345", true);
  const { connect, files } = await w.phone({ joined: false });
  await connect.redeem({ ...LINK, service: w.base, signingKey: key(7) });
  w.account.machines = forged;
  await connect.refresh();
  assert.deepEqual(await connect.open("studio"), { kind: "closed", code: "key_changed" });
  assert.equal(host.hello, undefined, "it was told nothing");

  // The next launch knows the key too.
  const again = new ConnectClient({ storage: { readKeys: async () => files.keys, readAccount: async () => files.account, writeAccount: async () => {} }, crypto: nodeCrypto, clock: w.clock, device: { id: () => "phone-1", name: "Pixel", os: "android" }, socket: () => assert.fail("nothing is dialed") });
  await again.load();
  assert.deepEqual(await again.open("studio"), { kind: "closed", code: "key_changed" });
  again.dispose();
});

test("ends a channel to a computer that holds another one", async (t) => {
  const w = await world(t);
  const { host } = w.machine("studio");
  const { connect } = await w.phone();
  assert.equal((await connect.open("studio")).kind, "open");
  const honest = w.directory.bind(w);
  w.directory = () => ({ ...honest(), machines: [] });
  w.invites.set("invite-23456", true);
  await connect.redeem({ ...LINK, service: w.base, invite: "invite-23456", secret: "secret-23456", signingKey: key(7) });
  await w.until(() => host.channels.size === 0, "the channel to end");
  assert.equal(host.hello.invite, "secret-12345", "the new secret stays here");
});

test("gets in a phone that the computer turned away", async (t) => {
  const w = await world(t);
  const { host } = w.machine("studio");
  host.approval = {};
  const { connect } = await w.phone();
  const answer = async () => {
    await connect.open("studio");
    let session;
    void connect.session("studio").then((said) => (session = said));
    await w.until(() => session, "the computer's answer");
    return session.kind;
  };
  assert.equal(await answer(), "waiting");
  await w.until(() => host.approval.decide, "the question");
  host.approval.decide(false);
  await w.until(async () => (await answer()) === "failed", "the no");
  host.secret = "secret-23456";
  w.invites.set("invite-23456", true);
  await connect.redeem({ ...LINK, service: w.base, invite: "invite-23456", secret: "secret-23456", signingKey: host.daemon.signingKey });
  assert.equal(await answer(), "token");
});

test("or the first one a computer proved stays while the service leaves it out, until a person removes it", async (t) => {
  const w = await world(t);
  const { host } = w.machine("studio");
  const { connect } = await w.phone();
  assert.equal((await connect.open("studio")).kind, "open");
  w.account.machines = [];
  await connect.refresh();
  const { signing, signingKey } = w.daemon("other").daemon;
  Object.assign(host.daemon, { signing, signingKey });
  w.account.machines = [host.entry()];
  await connect.refresh();
  assert.deepEqual(await connect.open("studio"), { kind: "closed", code: "key_changed" });
  await connect.remove("machine", "studio");
  w.account.machines = [host.entry()];
  await connect.refresh();
  assert.equal((await connect.open("studio")).kind, "open");
});
});
