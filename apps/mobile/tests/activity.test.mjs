// Home's Activity tile and the Activity page read one selector (round 13): the
// tile said "1 process" while the page, reading only the computer the phone is
// at, said nothing was running. Both now read every linked machine's lists in
// the active space (`useSpaceLive`) through `activityRows`.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
registerHooks({ resolve(specifier, context, next) {
  const url = specifier.startsWith(".") && context.parentURL ? new URL(specifier, context.parentURL) : null;
  if (url?.protocol === "file:" && !/\.[a-z]+$/i.test(url.pathname) && existsSync(fileURLToPath(url) + ".ts")) return { shortCircuit: true, url: url.href + ".ts" };
  return next(specifier, context);
} });
const { buildLists } = await import("../src/state/machineLists.ts");
const { pendingOf } = await import("../../../packages/kybern-client/src/threadAttention.ts");
const { activityRows, homeBento, spaceThreads } = await import("../src/features/homeModel.ts");
const { MachineSet } = await import("../../../packages/kybern-client/src/machines.ts");
const { MachineCache } = await import("../../../packages/kybern-client/src/machineCache.ts");
const { FakeClient, fakeWorld, manualClock, memoryCredentials, memoryStore, verifyProof } = await import("../../../packages/kybern-client/tests/machine-fakes.mjs");

const project = (id, name, root) => ({ id, name, path: `/w/${name}`, is_git: true, brief_in_all_threads: false, repo: { root_commit: root }, created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z" });
const thread = (id, project_id, updated_at, extra = {}) => ({ id, project_id, title: id, status: "idle", pinned: false, provider: { kind: "codex" }, updated_at, ...extra });
const noSignals = { unread: {}, pending: {} };

/** The Mac (where the phone is) with nothing at work, and fedora running one process. */
async function network() {
  const clock = manualClock();
  const set = new MachineSet({ store: memoryStore([]), credentials: memoryCredentials(), deviceId: "d", verifyProof, clock, cache: new MachineCache(), localMachineId: "mac" });
  const world = fakeWorld(clock);
  const open = async (id, lists, acts = []) => {
    const host = { machineId: id, online: true, info: { machine_id: id, environment_id: id, features: [] } };
    const client = new FakeClient(world, host, { url: `ws://${id}/ws` }, "t");
    client.info = host.info; client.status = "open";
    await set.adoptConnection({ machineId: id, name: id }, client, { autoRefresh: false, lists: { ...lists, activity: acts } });
  };
  const mac = { projects: [project("p1", "camera-app", "r1")], threads: [thread("t-mac", "p1", "2026-10-02T00:00:00Z")], activity: [] };
  await open("mac", mac);
  await open("fedora", { projects: [project("f1", "kybern", "r2")], threads: [thread("t-dev", "f1", "2026-10-03T00:00:00Z")] }, [
    { thread_id: "t-dev", active_agents: 0, active_processes: 1, active_monitors: 0 },
  ]);
  set.setLocalMachine("mac");
  return { set, mac };
}

test("a process on another machine is counted on Home and listed on Activity, from the same rows", async () => {
  const { set, mac } = await network();
  const lists = buildLists(set.merged(), mac, null, (id) => set.activityOf(id));
  const isWorking = (t) => lists.activity.some((a) => a.thread_id === t.id && a.active_agents + a.active_processes + a.active_monitors > 0);
  const live = spaceThreads(lists.threads, lists.projects);
  const bento = homeBento(live, noSignals, isWorking, lists.activity);
  const rows = activityRows(live, lists.activity, isWorking);
  assert.equal(bento.activity.line, "1 process");
  assert.deepEqual(rows.map((r) => [r.thread.id, r.processes]), [["t-dev", 1]]);
  assert.equal(bento.activity.threads, rows.length);
  // The old page read only the computer the phone is at, which has nothing at work.
  assert.deepEqual(activityRows(spaceThreads(mac.threads, mac.projects), mac.activity, () => false), []);
});

test("the tile is Idle exactly when the page is empty, and never Idle over a working thread", () => {
  const p = [{ id: "p" }];
  const idle = [thread("a", "p", "2026-10-02T00:00:00Z")];
  assert.equal(homeBento(idle, noSignals, () => false, []).activity.line, null);
  assert.deepEqual(activityRows(idle, [], () => false), []);
  const answering = [thread("b", "p", "2026-10-02T00:00:00Z", { status: "running" })];
  const working = (t) => t.status === "running";
  assert.equal(homeBento(spaceThreads(answering, p), noSignals, working, []).activity.line, "1 thread working");
  assert.equal(activityRows(spaceThreads(answering, p), [], working).length, 1);
});

test("activity outside the space, in a subagent or an archived thread counts nowhere", () => {
  const threads = [
    thread("here", "p", "2026-10-02T00:00:00Z"),
    thread("other-space", "q", "2026-10-02T00:00:00Z"),
    thread("child", "p", "2026-10-02T00:00:00Z", { parent_thread_id: "here" }),
    thread("old", "p", "2026-10-02T00:00:00Z", { status: "archived" }),
  ];
  const activity = threads.map((t) => ({ thread_id: t.id, active_agents: 0, active_processes: 1, active_monitors: 0 }));
  const live = spaceThreads(threads, [{ id: "p" }]);
  assert.deepEqual(activityRows(live, activity, () => false).map((r) => r.thread.id), ["here"]);
  assert.equal(homeBento(live, noSignals, () => false, activity).activity.line, "1 process");
});

test("Home and the Activity page read the same lists and the same selector", () => {
  const home = readFileSync(new URL("../app/index.tsx", import.meta.url), "utf8");
  const page = readFileSync(new URL("../app/activity.tsx", import.meta.url), "utf8");
  for (const source of [home, page]) assert.match(source, /useSpaceLive\(\)/);
  assert.match(page, /activityRows\(live, lists\.activity, isWorking\)/);
  assert.doesNotMatch(page, /app\.(threads|activity)\b/, "the page never reads only the computer the phone is at");
  assert.doesNotMatch(home, /View agent activity/, "no working link among the composer's pickers");
});

test("a thread that waits for the person is counted once on Home, also when only its agents ask", () => {
  const at = "2026-10-02T00:00:00Z";
  const threads = [thread("lead", "p", at, { status: "running" }), thread("both", "p", at, { status: "awaiting-approval" }), thread("quiet", "p", at)];
  // What the daemon's activity says: the lead's agents ask, and the other one asks itself while its agent does too.
  const pending = Object.fromEntries([
    { thread_id: "lead", pending_request: null, pending_child_request: "approval" },
    { thread_id: "both", pending_request: "approval", pending_child_request: "question" },
  ].map((summary) => [summary.thread_id, pendingOf(summary)]));
  const { needs, running } = homeBento(threads, { unread: {}, pending }, (t) => t.status === "running", []);
  assert.deepEqual([needs.count, running.count], [2, 0]);
});
