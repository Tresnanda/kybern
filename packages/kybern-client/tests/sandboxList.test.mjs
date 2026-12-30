import assert from "node:assert/strict";
import test from "node:test";
import { sandboxAddedUp, canSleepListed, deletePreparedCopy, listedPlace, namedUses, sandboxAwake, sandboxDayLabel, sandboxesInOrder, sandboxesOfThreads, sandboxListWord, sandboxMonth, sandboxShort, spokenUse } from "../src/sandboxList.ts";
import { deleteSandboxAsk } from "../src/sandboxRecovery.ts";

const at = (n) => `2026-12-${String(n).padStart(2, "0")}T10:00:00Z`;
const spend = (micros) => ({ amounts: [{ currency: "USD", micros }], at_least: false, running_seconds: 60 });
const agents = (count) => Array.from({ length: count }, (_, i) => `agent-${i}`);
const many = { thread_id: "lead", title: "Rebuild the checkout", provider: "claude-code", inside: false, agents: agents(13) };

test("the sandboxes that are on come first, then the ones asleep, and what new ones are copied from last", () => {
  const item = (box_id, state, day, prepared) => ({ box_id, state, created_at: at(day), prepared });
  const list = [item("template", "asleep", 9, true), item("old", "asleep", 1), item("new", "asleep", 5), item("on", "on", 2), item("waits", "waiting", 3), item("broken", "failed", 1)];
  assert.deepEqual(sandboxesInOrder(list).map((one) => one.box_id), ["waits", "on", "broken", "new", "old", "template"]);
  // Working or waiting is no other place: rows don't jump while agents work.
  assert.deepEqual(sandboxesInOrder(list.map((one) => (one.box_id === "on" ? { ...one, state: "working" } : one))).map((one) => one.box_id).slice(0, 2), ["waits", "on"]);
});

test("a row says its size and project, what it does and what can be done", () => {
  assert.equal(listedPlace({ project_name: "Kybern", cpus: 16, memory_mb: 32768 }), "16 CPUs, 32 GB · Kybern");
  assert.equal(listedPlace({ project_name: "Kybern" }), "Kybern");
  assert.equal(listedPlace({}), "");
  assert.equal(spokenUse(many), "Rebuild the checkout, Claude Code, 13 agents");
  assert.equal(spokenUse({ thread_id: "own", title: "", provider: "codex", inside: true }), "Untitled, Codex");
  assert.equal(sandboxListWord("waiting"), "Waiting for you");
  assert.deepEqual(["on", "working", "asleep", "starting", "deleting"].map((state) => canSleepListed({ state })), [true, true, false, false, false]);
  assert.equal(canSleepListed({ state: "on", prepared: true }), false);
});

test("an older machine's threads become its sandboxes, with agents under the thread that started them", () => {
  const box = (box_id, stage) => ({ service: "boat", box_id, name: `web-${box_id}`, state: "awake", stage });
  const agent = (id, parent, sandbox, status = "idle") => ({ id, title: id, provider: { kind: "claude-code", instance: "default" }, status, project_id: "web", parent_thread_id: parent, delegation: { parent_thread_id: parent }, sandbox, created_at: at(4) });
  const threads = [
    agent("one", "lead", box("1", "working"), "running"),
    agent("two", "one", box("1", "idle")),
    { id: "own", title: "Fix login", provider: { kind: "opencode", instance: "default" }, status: "idle", project_id: "web", sandbox: box("1", "idle"), created_at: at(5) },
    agent("asks", "lead", box("2", "working"), "awaiting-approval"),
    { id: "gone", title: "Old", status: "idle", project_id: "web", sandbox: { service: "boat", state: "gone", stage: "deleted" }, created_at: at(1) },
  ];
  const lead = { id: "lead", title: "Rebuild the checkout", provider: { kind: "codex", instance: "default" } };
  const [first, second, ...rest] = sandboxesOfThreads(threads, (id) => (id === "lead" ? lead : undefined), [{ box_id: "1", cost: spend(5) }]);
  assert.deepEqual(rest, []);
  assert.deepEqual([first.box_id, first.name, first.state, first.cost.amounts[0].micros], ["1", "web-1", "working", 5]);
  assert.deepEqual(first.used_by, [
    { thread_id: "lead", title: "Rebuild the checkout", provider: "codex", inside: false, agents: ["one", "two"] },
    { thread_id: "own", title: "Fix login", provider: "opencode", inside: true, agents: [] },
  ]);
  assert.deepEqual([second.state, second.used_by[0].agents, second.cost.amounts], ["waiting", ["asks"], []]);
  // The thread above isn't known: the agent stands for itself instead of vanishing.
  assert.equal(sandboxesOfThreads(threads, () => undefined)[0].used_by[0].thread_id, "one");
});

test("a month has every one of its days, in the person's time zone", () => {
  const month = sandboxMonth([{ date: "2026-11-01", cost: spend(1) }], new Date("2026-10-31T23:30:00Z"), "Europe/Berlin");
  assert.equal(month.length, 30);
  assert.deepEqual([month[0].date, month[0].cost?.amounts[0].micros, month[29].date, month[29].cost], ["2026-11-01", 1, "2026-11-30", null]);
  assert.deepEqual(month.map((one) => one.ahead).slice(0, 2), [false, true]);
  assert.equal(sandboxMonth([], new Date("2028-02-10T12:00:00Z"), "UTC").length, 29);
  assert.equal(sandboxDayLabel("2026-11-01"), "Nov 1");
  assert.deepEqual([20, 180, 3600, 3900, 4_500_000].map(sandboxAwake), ["less than a minute", "3 min", "1 h", "1 h 5 min", "1,250 h"]);
  assert.deepEqual(["less than $0.01", "at least $4.20", "$4.20", "less than a minute"].map(sandboxShort), ["<$0.01", "$4.20+", "$4.20", "<1 min"]);
});

test("the month adds up day by day until today, by time awake while a price is missing", () => {
  const day = (cost, ahead = false) => ({ date: "2026-12-01", cost, ahead });
  assert.deepEqual(sandboxAddedUp([day(null), day(spend(50)), day(null), day(spend(150)), day(null, true)]), [0, 0.25, 0.25, 1]);
  assert.deepEqual(sandboxAddedUp([day(spend(50)), day({ amounts: [], at_least: false, running_seconds: 180 })]), [0.25, 1]);
  assert.deepEqual(sandboxAddedUp([day(null), day({ ...spend(0), running_seconds: 0 })]), [0, 0]);
});

test("deleting a sandbox names the thread that agents work for, not each agent", () => {
  const box = { id: "agent-0", sandbox: { name: "kybern-1", service: "instabox" } };
  const found = { threads: agents(13), unsaved: ["agent-0"], titles: Object.fromEntries(agents(13).map((id) => [id, id])) };
  const ask = (more, listed) => deleteSandboxAsk(box, { ...found, ...more }, () => undefined, listed);
  assert.deepEqual(ask({}, { state: "working", used_by: [many] }), {
    title: "Delete kybern-1?", body: "13 agents of “Rebuild the checkout” run in it. Kybern stops them and saves their work first.", confirm: "Delete sandbox",
    params: { thread_id: "agent-0", threads: agents(13) },
  });
  assert.match(ask({}, { state: "on", used_by: [many] }).body, /run in it\. Kybern saves their work first\.$/);
  assert.match(ask({ unsaved: [] }, { state: "asleep", used_by: [{ ...many, agents: ["agent-0"] }] }).body, /^1 agent of “Rebuild the checkout” runs in it\. The conversations and the saved work are kept\.$/);
  // Only the person's own threads: the words that were there before.
  assert.match(ask({}, { state: "on", used_by: [{ ...many, inside: true, agents: [] }] }).body, /Reply to continue in a new sandbox\.$/);
  const lost = ask({ deleting: true, unsaved_work: [{ thread_id: "agent-0", saved_at: at(4) }, { thread_id: "agent-1", saved_at: at(2) }] }, { state: "on", used_by: [many] });
  const [head, line, ...rest] = lost.body.split("\n");
  assert.deepEqual([head, rest.length], ["This isn’t saved and will be lost:", 0]);
  assert.match(line, /^2 agents of “Rebuild the checkout” after .*2/);
  assert.equal(lost.params.without_saving.length, 2);
  assert.equal(namedUses([{ ...many, inside: true }, { thread_id: "b", title: "Docs", inside: true }]), "“Rebuild the checkout” with 13 agents and “Docs”");
  assert.equal(deletePreparedCopy({ name: "kybern-template", service: "boat" }).title, "Delete kybern-template?");
});
