// What a person is told when the browser comes back from GitHub, with the shared client against the service its own tests use.
import assert from "node:assert/strict";
import test from "node:test";
import { TestWorld } from "../../../packages/kybern-client/tests/connect-world.mjs";
import { connectReturn } from "../src/state/connectReturn.ts";

async function phone(t, options) {
  const world = await new TestWorld().start();
  t.after(() => world.stop());
  const { connect } = await world.phone({ joined: false });
  const disk = { text: null };
  /** The app as it starts: again with the same disk when Android had ended it. */
  const app = () => {
    const shown = [];
    let heard = () => {};
    const back = connectReturn({
      connect: async () => connect,
      file: { read: () => disk.text, write: (text) => void (disk.text = text) },
      show: (state) => (shown.push(state), heard()),
    });
    /** What stays on screen once nothing is looked up any more. */
    const settled = async () => {
      while (!shown.length || shown.at(-1).at === "looking") await new Promise((resolve) => (heard = resolve));
      return shown.at(-1);
    };
    const open = (link, atStart = false) => (shown.splice(0), back.open(link, atStart), back.look(), settled());
    return { ...back, open, again: () => (shown.splice(0), back.look(), settled()), shown };
  };
  const signIn = async (at) => {
    const started = await connect.signIn(world.base);
    started.done.catch(() => {});
    await at.started(started.url);
    return started;
  };
  return { world, connect, app, signIn, disk };
}

test("the link of this phone's sign-in signs it in, and goes on meaning that", async (t) => {
  const { world, app, signIn, connect, disk } = await phone(t);
  await signIn(app());
  const link = world.browserBack();
  // Android ended the app behind the browser, and starts it with the link.
  const again = app();
  assert.deepEqual(await again.open(link, true), { at: "done", ours: true });
  assert.deepEqual(again.shown[2], { at: "looking", ours: true }, "it says what is going on");
  assert.equal(connect.account.login, "ada");
  assert.deepEqual(await again.open(link), { at: "done", ours: false }, "the page in the browser still has its button");
  await connect.signOut();
  assert.deepEqual(await app().open(link, true), { at: "done", ours: false }, "Android may start the app with an old link at any time");
  assert.doesNotMatch(disk.text, /code/);
});

test("somebody else's link is never this phone's sign-in, and the one under way goes on", async (t) => {
  const { world, app, signIn, connect } = await phone(t);
  const stranger = await world.phone({ id: "phone-2", joined: false });
  await stranger.connect.signIn(world.base);
  const theirs = world.browserBack();
  const here = app();
  await signIn(here);
  const mine = world.browserBack();
  for (const link of [theirs, mine.replace("code=code.", "code=code.0"), `${world.base}/c/back`]) {
    assert.deepEqual(await here.open(link), { at: "not_mine" });
    assert.ok(!connect.account);
  }
  assert.ok(!here.shown.some((state) => state.ours), "nothing says that this phone signs in");
  assert.deepEqual(await here.open(mine), { at: "done", ours: true });
  assert.deepEqual(world.account.devices.map(({ id }) => id), ["phone-1"]);
});

test("without a connection the same link works later; one that was cancelled is over", async (t) => {
  const { world, app, signIn, connect } = await phone(t);
  const here = app();
  await signIn(here);
  world.refuseLogin = "unavailable";
  const failed = await here.open(world.browserBack());
  assert.deepEqual([failed.at, failed.again, failed.error.code], ["failed", true, "unavailable"]);
  world.refuseLogin = undefined;
  assert.deepEqual(await here.again(), { at: "done", ours: true });
  await connect.signOut();

  (await signIn(here)).cancel();
  assert.deepEqual(await here.open(world.browserBack()), { at: "over" });
  await signIn(here);
  world.refuseLogin = "too_many_devices";
  const refused = await here.open(world.browserBack());
  assert.deepEqual([refused.at, refused.again, refused.error.code], ["failed", false, "too_many_devices"]);
});
