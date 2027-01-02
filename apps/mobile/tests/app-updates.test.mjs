// The phone app's update track: which channel expo-updates is told, and which app file is offered.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { CERTIFICATE, TRACKS } from "../scripts/app-file.mjs";
import { CHANNELS, FILES, NotPublished, parseAppFile, RELEASES } from "../src/state/appFile.ts";
import { appUpdates, FILES_KEPT_MS } from "../src/state/appUpdates.ts";

const STABLE = `${RELEASES}mobile-android/kybern.json`;
const DEV = `${RELEASES}mobile-android-dev/kybern.json`;
const file = (version_code, tag = "mobile-android") => JSON.stringify({ version: "0.4.0", version_code, url: `${RELEASES}${tag}/kybern.apk`, sha256: "00", size: 1 });

/** A phone whose downloads and choice outlive the app: `start()` is the app opening again, `built` the channel of its APK. */
function phone({ built = "preview", installed = 20 } = {}) {
  const world = { built, installed, chosen: null, disk: null, now: 10 * FILES_KEPT_MS, offline: false, published: {}, air: {}, asked: [], fetched: 0, read: [] };
  world.start = () =>
    appUpdates({
      air: {
        channel: world.chosen ?? world.built,
        follow: (channel) => void (world.chosen = channel),
        check: async () => {
          const channel = world.chosen ?? world.built;
          world.asked.push(channel);
          await world.hold?.();
          if (world.offline) throw new Error("Unable to resolve host");
          return { isAvailable: !!world.air[channel], isRollBackToEmbedded: false };
        },
        fetch: async () => (world.fetched++, { manifest: { id: world.air[world.chosen ?? world.built] } }),
      },
      disk: { read: () => world.disk, write: (text) => void (world.disk = text) },
      installed: world.installed,
      get: async (url) => {
        world.read.push(url);
        if (world.offline) throw new TypeError("Network request failed");
        if (!(url in world.published)) throw new NotPublished("404");
        return world.published[url];
      },
      now: () => world.now,
    });
  return world;
}
const settled = () => new Promise((resolve) => setImmediate(resolve));

test("a choice is looked up at once, survives a restart and a Stable APK, and goes back", async () => {
  const world = phone();
  world.air = { preview: "s1", dev: "d1" };
  const app = world.start();
  assert.equal(app.get().track, "stable");
  await app.choose("dev");
  assert.deepEqual(world.asked, ["dev"]);
  assert.equal(app.startsNext("d1"), true);

  world.installed = 21;
  const later = world.start();
  assert.equal(later.get().track, "dev");
  await later.choose("stable");
  assert.equal(world.asked.at(-1), "preview");
  assert.equal(world.start().get().track, "stable");
});

test("an APK built for Dev starts on Dev and stays there under a Stable APK", () => {
  const world = phone({ built: "dev" });
  const app = world.start();
  assert.equal(app.get().track, "dev");
  app.keepTrack();
  world.built = "preview";
  assert.equal(world.start().get().track, "dev");
});

test("leaving Dev holds when Android starts the screens again in the same run", async () => {
  const world = phone({ built: "dev" });
  const app = world.start();
  app.keepTrack();
  await app.choose("stable");
  app.keepTrack();
  assert.equal(world.chosen, "preview");
});

test("a build that follows neither track offers no choice and is left alone", async () => {
  const world = phone({ built: "production" });
  const app = world.start();
  app.keepTrack();
  await app.check();
  assert.equal(app.get().track, null);
  assert.equal(world.chosen, null);
  assert.deepEqual(world.read, []);
});

test("an update that came for the other track is not what a restart brings up", async () => {
  const world = phone();
  world.air = { dev: "d1" };
  const app = world.start();
  await app.choose("dev");
  await app.choose("stable");
  assert.equal(app.startsNext("d1"), false);
  assert.equal(app.startsNext("came with the start"), true);
});

test("a check still under way for the track just left downloads nothing", async () => {
  const world = phone();
  world.air = { dev: "d1" };
  const app = world.start();
  let free;
  world.hold = () => new Promise((resolve) => (free = resolve));
  const dev = app.choose("dev");
  world.hold = undefined;
  await app.choose("stable");
  free();
  await dev;
  assert.equal(world.fetched, 0);
  assert.equal(app.get().checking, false);
});

test("the newest file of the track is offered, Dev also gets Stable's, and only over an older one", async () => {
  const world = phone();
  world.published = { [STABLE]: file(22), [DEV]: file(21, "mobile-android-dev") };
  const app = world.start();
  app.opened();
  await settled();
  assert.deepEqual(world.read, [STABLE]);
  assert.equal(app.newer().versionCode, 22);
  await app.choose("dev");
  assert.equal(app.newer().versionCode, 22);
  world.published[DEV] = file(23, "mobile-android-dev");
  await app.check();
  assert.equal(app.newer().url, `${RELEASES}mobile-android-dev/kybern.apk`);

  world.installed = 23;
  const dev = world.start();
  assert.equal(dev.newer(), null);
  assert.equal(dev.ahead(), false);
  await dev.choose("stable");
  assert.equal(dev.newer(), null);
  assert.equal(dev.ahead(), true);
});

test("the files are read again after a few hours, and after a start without a connection", async () => {
  const world = phone();
  world.offline = true;
  world.start().opened();
  await settled();
  world.offline = false;
  world.published = { [STABLE]: file(22) };
  const app = world.start();
  app.opened();
  await settled();
  app.opened();
  world.now += FILES_KEPT_MS - 1;
  world.start().opened();
  assert.equal(world.read.length, 2);
  world.now += 1;
  app.opened();
  assert.equal(world.read.length, 3);
});

test("a missing or broken file is silent when the app opens and told on a check", async () => {
  for (const published of [{}, { [STABLE]: "<html>" }, { [STABLE]: "null" }]) {
    const world = phone();
    world.published = published;
    const app = world.start();
    app.opened();
    await settled();
    assert.equal(app.get().error, undefined);
    assert.equal(app.newer(), null);
    await app.check();
    assert.ok(app.get().error instanceof NotPublished);
    assert.equal(app.get().checked, false);
  }
});

test("\"Not now\" holds over restarts, until the next version", async () => {
  const world = phone();
  world.published = { [STABLE]: file(22) };
  const app = world.start();
  await app.check();
  app.notNow();
  assert.equal(world.start().get().notNow, 22);
  world.published[STABLE] = file(23);
  await app.check();
  assert.ok(app.newer().versionCode > app.get().notNow);
});

test("only files of Kybern's releases are taken", () => {
  const at = (url) => parseAppFile(JSON.stringify({ version: "1", version_code: 2, url }));
  assert.ok(at(`${RELEASES}mobile-android-dev/kybern.apk`));
  for (const url of [`${RELEASES}../../../../evil/kybern.apk`, `${RELEASES}mobile-android/..`, `${RELEASES}a/b?c`, "https://github.com/Tresnanda/kybern/releases/download.evil/a/b", "http://github.com/Tresnanda/kybern/releases/download/a/b", "https://example.com/kybern.apk"]) assert.equal(at(url), null, url);
  assert.equal(parseAppFile(JSON.stringify({ version: "1", version_code: "2", url: `${RELEASES}a/b` })), null);
});

test("the script that writes the files means the same tracks and certificate as the app and the service", () => {
  for (const track of ["stable", "dev"]) {
    assert.equal(TRACKS[track].channel, CHANNELS[track]);
    assert.equal(FILES[track], `${RELEASES}${TRACKS[track].tag}/kybern.json`);
  }
  assert.ok(readFileSync(new URL("../../../services/connect/src/worker.ts", import.meta.url), "utf8").includes(CERTIFICATE));
});
