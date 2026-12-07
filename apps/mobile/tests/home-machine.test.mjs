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
const { chooseHome } = await import("../src/machines/home.ts");
const { MachineHub } = await import("../src/machines/hub.ts");
const { RECONNECT_GRACE_MS } = await import("../src/state/reconnectGrace.ts");
const { MachineCache } = await import("../../../packages/kybern-client/src/machineCache.ts");
const { FakeClient, fakeWorld, manualClock, memoryCredentials, memoryStore } = await import("../../../packages/kybern-client/tests/machine-fakes.mjs");

const up = (machineId, extra = {}) => ({ machineId, live: true, phase: "live", member: true, ...extra });
const down = (machineId, phase = "offline") => ({ machineId, live: false, phase, member: true });

test("home is the paired computer while it answers or briefly drops, else a live member, sticky until the paired one is back", () => {
  const fedora = up("fedora", { latencyMs: 40 });
  const vps = up("vps", { latencyMs: 10 });
  assert.equal(chooseHome({ primaryId: "mac", primaryPhase: "live", current: "fedora", candidates: [fedora] }), "mac", "back: fail back at once");
  assert.equal(chooseHome({ primaryId: "mac", primaryPhase: "settling", current: "mac", candidates: [fedora] }), "mac", "a blip never fails over");
  assert.equal(chooseHome({ primaryId: "mac", primaryPhase: "reconnecting", current: "mac", candidates: [fedora, vps] }), "vps", "past the grace: the nearest member");
  assert.equal(
    chooseHome({ primaryId: "mac", primaryPhase: "reconnecting", current: "mac", candidates: [up("box", { member: false, latencyMs: 1 }), fedora] }),
    "fedora",
    "a member (it can queue sends) before a closer machine that is not one",
  );
  assert.equal(chooseHome({ primaryId: "mac", primaryPhase: "offline", current: "fedora", candidates: [fedora, vps] }), "fedora", "home stays put while it serves");
  // A return to the app gives every machine a fresh grace: the paired computer settling must not pull home back.
  assert.equal(chooseHome({ primaryId: "mac", primaryPhase: "settling", current: "fedora", candidates: [down("fedora", "settling"), vps] }), "fedora");
  assert.equal(chooseHome({ primaryId: "mac", primaryPhase: "offline", current: "fedora", candidates: [down("fedora"), vps] }), "vps", "home itself went away");
  assert.equal(chooseHome({ primaryId: "mac", primaryPhase: "offline", current: "fedora", candidates: [down("fedora")] }), "mac", "nothing answers: the paired computer, offline");
  assert.equal(chooseHome({ primaryId: undefined, primaryPhase: "offline", current: undefined, candidates: [vps] }), undefined, "nothing paired");
});

const rec = (machineId) => ({ machineId, name: machineId, routes: [{ kind: "direct_advertised", url: `http://${machineId}.tail.ts.net:4173` }], member: false });
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };

test("the hub fails over to a live member past the grace and back when the paired computer answers", async () => {
  const clock = manualClock();
  const world = fakeWorld(clock);
  const timers = [];
  const hub = new MachineHub({
    store: memoryStore([rec("mac"), rec("fedora")]),
    credentials: memoryCredentials({ mac: "tok-mac", fedora: "tok-fedora" }),
    cache: new MachineCache(),
    deviceId: "phone-1",
    clock,
    transport: world.transport,
    setTimer: (fn) => { timers.push(fn); return timers.length; },
    clearTimer: () => {},
  });
  const runTimers = () => timers.splice(0).forEach((fn) => fn());
  try {
    world.host("http://fedora.tail.ts.net:4173", "fedora", { features: [] });
    world.lists("fedora", [], []);
    const host = { machineId: "mac", online: true, info: { machine_id: "mac", environment_id: "mac", version: "0.20.0", features: [] } };
    const mac = new FakeClient(world, host, { url: "ws://mac.tail.ts.net:4173/ws" }, "app-token");
    const moves = [];
    hub.onHomeChange(() => moves.push(hub.homeMachineId));
    await hub.beginPrimary(mac, { machineId: "mac", name: "Mac" });
    mac.info = host.info;
    mac.setStatus("open");
    hub.observePrimary();
    await hub.primaryOpened(mac);
    runTimers();
    await settle();
    assert.equal(hub.homeMachineId, "mac");
    assert.equal(hub.awayHomeId, undefined);

    // The Mac sleeps. Within the grace nothing moves.
    mac.setStatus("reconnecting");
    hub.observePrimary();
    await clock.advance(RECONNECT_GRACE_MS - 500);
    runTimers();
    assert.equal(hub.homeMachineId, "mac", "a short drop keeps the paired computer home");
    // Past the grace fedora serves as home.
    await clock.advance(1_000);
    runTimers();
    await settle();
    assert.equal(hub.homeMachineId, "fedora");
    assert.equal(hub.awayHomeId, "fedora");

    // Back to the app while the Mac still sleeps: home does not flap back for the fresh grace.
    void hub.foreground();
    await settle();
    assert.equal(hub.homeMachineId, "fedora");

    // The Mac answers again: home goes back at once.
    mac.setStatus("open");
    hub.observePrimary();
    assert.equal(hub.homeMachineId, "mac");
    assert.equal(hub.awayHomeId, undefined);
    assert.deepEqual(moves.filter((id, i) => moves[i - 1] !== id), ["mac", "fedora", "mac"]);
  } finally {
    hub.dispose();
  }
});
