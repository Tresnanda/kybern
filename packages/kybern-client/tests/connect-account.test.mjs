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
test("sign in in the browser, which brings the code back to this app", async (t) => {
  const w = await world(t);
  w.machine("studio");
  const { connect, files } = await w.phone({ joined: false });
  const signIn = await connect.signIn(w.base);
  assert.equal(signIn.code, "ABCD-EFGH");
  assert.deepEqual([...w.logins.values()][0].asked, { name: "Pixel", way: "phone" });
  const state = settled(signIn.done);
  connect.suspend();
  const link = w.browserBack();
  await w.settle();
  assert.deepEqual([state.done, w.account.devices], [undefined, []], "GitHub's answer alone adds nothing");
  connect.resume();
  assert.equal(await connect.returned(link), "signed_in");
  await signIn.done;
  assert.equal(connect.account.login, "ada");
  assert.deepEqual(connect.machines().map((machine) => machine.id), ["studio"]);
  const keys = JSON.parse(files.keys);
  assert.ok(!files.account.includes(keys.signing), "the secrets are only in the secure store");
  assert.equal(keys.login, undefined, "and that of the sign-in is gone");
  assert.equal(await connect.returned(link), "not_mine", "a link works once");
});

test("a link for a sign-in this phone did not start is ignored, and nobody is told", async (t) => {
  const w = await world(t);
  const mine = await w.phone({ joined: false });
  const stranger = await w.phone({ id: "phone-2", joined: false });
  const theirs = settled((await stranger.connect.signIn(w.base)).done);
  const link = w.browserBack();
  const before = w.calls.length;
  assert.equal(await mine.connect.returned(link), "not_mine");
  // Also while this phone signs in itself.
  const own = await mine.connect.signIn(w.base);
  assert.equal(await mine.connect.returned(link), "not_mine");
  const back = w.browserBack();
  for (const odd of ["", "kybern://thread/1", back.replace(w.base, "https://evil.example"), `${back}#x`, back.replace("login=", "login=x"), `${w.base}/c#1,a,b`])
    assert.equal(await mine.connect.returned(odd), "not_mine", odd);
  assert.deepEqual(w.calls.slice(before), ["POST /v1/logins"]);
  assert.deepEqual([theirs.done, w.account.devices], [undefined, []]);
  assert.equal(await mine.connect.returned(back), "signed_in");
  await own.done;
  assert.deepEqual(w.account.devices.map(({ id }) => id), ["phone-1"]);
});

test("the sign-in goes on when Android ended the app behind the browser", async (t) => {
  const w = await world(t);
  const { connect, files } = await w.phone({ joined: false });
  await connect.signIn(w.base);
  const link = w.browserBack();
  const again = new ConnectClient({ storage: { readKeys: async () => files.keys, writeKeys: async (text) => void (files.keys = text), readAccount: async () => null, writeAccount: async () => {} }, crypto: nodeCrypto, clock: w.clock, device: { id: () => "other", name: "Pixel", os: "android" }, socket: () => assert.fail() });
  // The same link twice, as a system may hand it over at the start and again to a listener.
  assert.deepEqual(await Promise.all([again.returned(link), again.returned(link)]), ["signed_in", "not_mine"]);
  assert.equal(again.account.login, "ada");
  assert.equal(again.deviceId, "phone-1");
  again.dispose();
});

test("a failed, expired or cancelled sign-in says which, and a lost connection can be tried again", async (t) => {
  const w = await world(t);
  const { connect } = await w.phone({ joined: false });
  const start = async () => settled((await connect.signIn(w.base)).done);
  const failed = await start();
  w.refuseLogin = "unavailable";
  await assert.rejects(connect.returned(w.browserBack()), { code: "unavailable" });
  assert.equal(failed.error, undefined, "it goes on");
  w.refuseLogin = undefined;
  await assert.rejects(connect.returned(w.browserBack().replace("code.", "code.0")), { code: "bad_request" });
  w.refuseLogin = "too_many_devices";
  await assert.rejects(connect.returned(w.browserBack()), { code: "too_many_devices" });
  w.refuseLogin = undefined;
  assert.equal(await connect.returned(w.browserBack()), "not_mine");
  const expired = await start();
  await w.pass(11 * 60_000);
  assert.equal(await connect.returned(w.browserBack()), "not_mine");
  const signIn = await connect.signIn(w.base);
  const cancelled = settled(signIn.done);
  signIn.cancel();
  assert.equal(await connect.returned(w.browserBack()), "not_mine");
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
