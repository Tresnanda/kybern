// The Pull requests page on a phone linked to several machines (round 13): the
// thread menu opened it with the thread's own project id, which for a
// repository checked out on two machines isn't the id the merged lists show,
// so it said "No GitHub projects". `pullScope` resolves the id, lists GitHub
// projects only, and waits for the lists before it says there are none.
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
const { buildLists } = await import("../src/state/machineLists.ts");
const { hasGitHubPulls, listedProjectId, pullScope } = await import("../src/features/pullsModel.ts");
const { MachineSet } = await import("../../../packages/kybern-client/src/machines.ts");
const { MachineCache } = await import("../../../packages/kybern-client/src/machineCache.ts");
const { FakeClient, fakeWorld, manualClock, memoryCredentials, memoryStore, verifyProof } = await import("../../../packages/kybern-client/tests/machine-fakes.mjs");

const project = (id, name, root, remote = `github.com/owner/${name}`) => ({ id, name, path: `/w/${name}`, is_git: true, brief_in_all_threads: false, repo: { root_commit: root, remote }, created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z" });
const thread = (id, project_id) => ({ id, project_id, title: id, status: "idle", pinned: false, provider: { kind: "codex" }, updated_at: "2026-10-02T00:00:00Z" });

/** The Mac (where the phone is) and fedora both have camera-app; fedora also has inference-lab. */
async function network() {
  const clock = manualClock();
  const set = new MachineSet({ store: memoryStore([]), credentials: memoryCredentials(), deviceId: "d", verifyProof, clock, cache: new MachineCache(), localMachineId: "mac" });
  const world = fakeWorld(clock);
  const open = async (id, lists) => {
    const host = { machineId: id, online: true, info: { machine_id: id, environment_id: id, features: [] } };
    const client = new FakeClient(world, host, { url: `ws://${id}/ws` }, "t");
    client.info = host.info; client.status = "open";
    await set.adoptConnection({ machineId: id, name: id }, client, { autoRefresh: false, lists: { ...lists, activity: [] } });
  };
  await open("mac", { projects: [project("m-cam", "camera-app", "r1")], threads: [] });
  await open("fedora", { projects: [project("f-cam", "camera-app", "r1"), project("f-lab", "inference-lab", "r2")], threads: [thread("t-f", "f-cam")] });
  set.setLocalMachine("mac");
  const view = set.merged();
  return { view, lists: buildLists(view, { projects: [], threads: [], activity: [] }, null) };
}

test("a thread on another machine opens its repository's pull requests, not an empty page", async () => {
  const { view, lists } = await network();
  assert.deepEqual(lists.projects.map((p) => p.id), ["m-cam", "f-lab"], "the shared repository is listed under the Mac's id");
  // The thread menu passes the thread's own project id: fedora's.
  assert.equal(listedProjectId("f-cam", lists.projects, view.projects), "m-cam");
  const scope = pullScope({ projects: lists.projects, logical: view.projects, projectId: "f-cam", listed: true });
  assert.equal(scope.kind, "ready");
  assert.deepEqual(scope.targets.map((p) => p.id), ["m-cam"]);
  assert.equal(scope.selected.name, "camera-app");
  // The old filter: the raw id against the merged lists found nothing.
  assert.deepEqual(lists.projects.filter((p) => p.id === "f-cam"), []);
});

test("every machine's GitHub projects are listed; an unknown link falls back to all of them", async () => {
  const { view, lists } = await network();
  const scope = pullScope({ projects: lists.projects, logical: view.projects, projectId: "gone", listed: true });
  assert.deepEqual(scope.targets.map((p) => p.name), ["camera-app", "inference-lab"]);
  assert.equal(scope.selected, null);
});

test("while the lists load the page waits; only loaded lists without GitHub projects say so", () => {
  assert.deepEqual(pullScope({ projects: [], logical: [], projectId: null, listed: false }), { kind: "loading" });
  assert.deepEqual(pullScope({ projects: [], logical: [], projectId: null, listed: true }), { kind: "none" });
  const local = { ...project("p", "notes", "r9"), repo: { root_commit: "r9", remote: null } };
  assert.deepEqual(pullScope({ projects: [local], logical: [], projectId: null, listed: true }), { kind: "none" });
});

test("GitHub only: a GitHub remote or a group; a repository not yet identified is trusted on is_git", () => {
  assert.equal(hasGitHubPulls(project("a", "a", "r", "github.com/o/a")), true);
  assert.equal(hasGitHubPulls(project("b", "b", "r", "gitlab.com/o/b")), false);
  assert.equal(hasGitHubPulls({ is_git: false, kind: "group", repo: null }), true);
  assert.equal(hasGitHubPulls({ is_git: true }), true);
  assert.equal(hasGitHubPulls({ is_git: false }), false);
});
