import assert from "node:assert/strict";
import { test } from "node:test";
import { agentBlocker, sandboxSignInRows } from "../src/sandboxAgentChoice.ts";
import { listedPlace } from "../src/sandboxList.ts";
import { signInsWith, sizesFor, systemsToChoose } from "../src/sandboxSystems.ts";

const size = (id, cpus, gb) => ({ id, cpus, memory_mb: gb * 1024 });
const instabox = { id: "instabox", systems: [{ system: "standard", in_chats: true }, { system: "omarchy", in_chats: true, without_service_sign_ins: true }, { system: "android", min_cpus: 4, min_memory_mb: 8192 }] };

test("there is a choice only between systems this version knows", () => {
  assert.deepEqual(systemsToChoose({ ...instabox, systems: [...instabox.systems, { system: "iphone" }, { system: "templeos" }] }).map((info) => info.system), ["standard", "omarchy", "android"]);
  for (const systems of [undefined, [], [{ system: "standard" }], [{ system: "standard" }, { system: "templeos" }]]) assert.deepEqual(systemsToChoose({ systems }), []);
});

test("the sizes a system can't run on aren't offered with it", () => {
  const sizes = [size("2x4", 2, 4), size("4x8", 4, 8), size("8x16", 8, 16)];
  assert.deepEqual(sizesFor(instabox.systems[2], sizes).map((one) => one.id), ["4x8", "8x16"]);
  assert.equal(sizesFor(instabox.systems[1], sizes), sizes);
  assert.equal(sizesFor(undefined, sizes), sizes);
});

test("on a system without the service's sign-ins an agent needs Kybern's, and there is no choice between two", () => {
  const services = [{ service: "instabox", through: "service", service_has: true }, { service: "boat", through: "service", service_has: true }];
  const signIns = [{ agent: "claude-code", status: "signed_out", methods: [], services }, { agent: "codex", status: "signed_in", methods: [], services }];
  const on = (index) => signInsWith(instabox.systems[index], "instabox", signIns);
  assert.equal(agentBlocker("claude-code", on(0), "instabox"), null);
  assert.equal(agentBlocker("claude-code", on(1), "instabox"), "signed_out");
  assert.equal(agentBlocker("claude-code", on(1), "boat"), null);
  assert.equal(agentBlocker("codex", on(1), "instabox"), null);
  const rows = (index) => Object.keys(sandboxSignInRows({ signIns: on(index), service: instabox, settings: null, projectId: "p" }));
  assert.deepEqual([rows(0), rows(1)], [["codex"], []]);
});

test("a sandbox is said to run something only when that isn't the standard system", () => {
  const item = { cpus: 4, memory_mb: 8192, project_name: "web" };
  assert.equal(listedPlace({ ...item, system: "omarchy" }), "Omarchy · 4 CPUs, 8 GB · web");
  assert.equal(listedPlace({ ...item, system: "standard" }), "4 CPUs, 8 GB · web");
  assert.equal(listedPlace(item), "4 CPUs, 8 GB · web");
});
