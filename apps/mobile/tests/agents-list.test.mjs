import assert from "node:assert/strict";
import test from "node:test";
import { agentsModel } from "../src/state/agents.ts";
import { agentBoxes, agentGroups, agentSections, agentsSegments, answersHere, liveProcessesOnly, rowParts, shownSegment } from "../src/features/agentsListModel.ts";
import { AT, agentsSummary, agentThreads } from "./sandbox-fixtures.mjs";

const NOW = Date.parse("2026-12-06T10:00:00Z");
const at = (minutesAgo) => new Date(NOW - minutesAgo * 60_000).toISOString();

const task = (id, status, kind = "command") => ({
  id,
  thread_id: "t",
  kind,
  title: `run ${id}`,
  status,
  backgrounded: false,
  started_at: at(10),
  completed_at: status === "running" ? null : at(5),
  updated_at: at(5),
  stats: {},
  capabilities: {},
});

const child = (id, status, delegation) => ({
  id,
  title: id,
  status,
  created_at: at(30),
  updated_at: at(2),
  provider: { kind: "claude-code" },
  delegation,
});

test("finished processes, failed ones included, leave the list and the count", () => {
  const model = liveProcessesOnly(
    agentsModel([], [task("a", "completed"), task("b", "running"), task("c", "failed"), task("d", "stopped")], NOW),
  );
  assert.deepEqual(model.processes.map((row) => row.key), ["task:b"]);
  assert.equal(model.runningProcesses, 1);
});

test("no running process: no Processes segment, and a requested one falls back to Agents", () => {
  const model = liveProcessesOnly(agentsModel([], [task("a", "completed")], NOW));
  assert.deepEqual(agentsSegments(model), []);
  assert.equal(shownSegment(model, "processes"), "agents");
});

test("a running process brings both segments back with live counts", () => {
  const model = liveProcessesOnly(agentsModel([], [task("a", "completed"), task("b", "running")], NOW));
  assert.deepEqual(agentsSegments(model), [
    { value: "agents", count: 0 },
    { value: "processes", count: 1 },
  ]);
  assert.equal(shownSegment(model, "processes"), "processes");
});

test("finished agents fold; working and waiting ones stay open", () => {
  const model = agentsModel(
    [
      child("done", "idle", { status: "completed", started_at: at(30), completed_at: at(14) }),
      child("working", "running", { status: "running", started_at: at(3) }),
    ],
    [],
    NOW,
  );
  const { live, finished } = agentSections(model.agents);
  assert.deepEqual(live.map((row) => row.title), ["working"]);
  assert.deepEqual(finished.map((row) => row.title), ["done"]);
});

test("a settled row's age moves to the trailing time; a live row keeps its elapsed in the status", () => {
  assert.deepEqual(rowParts({ subtitle: "Done · 11m 03s · 14 min ago", active: false }), {
    status: "Done · 11m 03s",
    time: "14 min ago",
  });
  assert.deepEqual(rowParts({ subtitle: "Working · 1m 04s", active: true }), { status: "Working · 1m 04s", time: "" });
  assert.deepEqual(rowParts({ subtitle: "Stopped", active: false }), { status: "Stopped", time: "" });
});

const waits = new Map([["asks", { kind: "question", since: NOW - 4 * 60_000 }]]);
const working = (id, workspace = "shared") => child(id, "running", { status: "running", started_at: at(10), workspace });

test("a waiting agent says what it waits for, and its clock stands still from then on", () => {
  const [row] = agentsModel([working("asks")], [], NOW, waits).agents;
  assert.equal(row.subtitle, "Needs input · 6m 00s", "ten minutes since it started, four of them waiting");
  assert.equal(row.phase, "waiting");
  assert.equal(agentsModel([working("asks")], [], NOW + 60_000, waits).agents[0].subtitle, row.subtitle);
  // An ended agent whose request is still open somewhere has ended.
  const ended = child("asks", "idle", { status: "completed", started_at: at(10), completed_at: at(2) });
  assert.equal(agentsModel([ended], [], NOW, waits).agents[0].phase, "done");
});

test("every agent stands once: in its sandbox's card, or among the ones on the computer", () => {
  const start = Date.parse(AT);
  const threads = [...agentThreads(start), { ...agentThreads(start)[0], id: "a-home", title: "Update the help pages", sandbox: null, delegation: { status: "running", workspace: "worktree", started_at: AT } }];
  const summary = { ...agentsSummary, sandboxes: [...agentsSummary.sandboxes, { box_id: "box-third", service: "boat", name: "acme-web-8", state: "awake", agents: ["a-cart"] }] };
  const boxes = agentBoxes(summary, new Map(threads.map((thread) => [thread.id, thread])), new Map(), start);
  assert.deepEqual(boxes.map((box) => [box.title, box.price, box.rows.map((row) => row.state)]), [
    ["acme-web-6", "$0.036 an hour", ["Needs approval", "Working · 14m", "Working · 6m", "Finished"]],
    ["acme-web-7", "$0.034 an hour", ["Working · 9m", "Working · 4m"]],
    ["acme-web-8", null, []],
  ]);
  const { needsYou, working: busy, finished } = agentGroups(agentsModel(threads, [], start).agents, boxes);
  const shown = [...boxes.flatMap((box) => box.rows), ...needsYou, ...busy, ...finished].map((row) => row.key);
  assert.equal(new Set(shown).size, shown.length);
  assert.equal(shown.length, threads.length);
  assert.deepEqual(busy.map((row) => row.key), ["thread:a-home"]);
});

test("a tap on a waiting agent answers it in the thread; every other row opens", () => {
  const [asks, busy] = agentsModel([working("asks"), working("busy")], [], NOW, waits).agents;
  assert.equal(answersHere(asks, waits), "asks");
  assert.equal(answersHere(busy, waits), null);
  assert.equal(answersHere(asks, new Map()), null, "its request isn't known here, so its thread has to show it");
});
