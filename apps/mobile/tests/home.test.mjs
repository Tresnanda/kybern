import assert from "node:assert/strict";
import test from "node:test";
import { dateSentence, greeting, greetingCount, homeCounts, homeTasks, todayRecap } from "../src/features/homeModel.ts";

const now = new Date(2026, 11, 6, 19, 30);
const today = (h) => new Date(2026, 11, 6, h).toISOString();
const yesterday = new Date(2026, 11, 5, 12).toISOString();
const thread = (id, extra = {}) => ({
  id,
  project_id: "p1",
  title: id,
  status: "idle",
  pinned: false,
  last_seq: 1,
  provider: { kind: "claude", instance: "default" },
  created_at: yesterday,
  updated_at: yesterday,
  ...extra,
});
const task = (id, extra = {}) => ({
  id,
  key: id,
  scope: "project",
  project_id: "p1",
  title: id,
  body: "",
  status: "todo",
  priority: 0,
  rank: 0,
  note_ids: [],
  runs: [],
  revision: 1,
  created_at: yesterday,
  updated_at: yesterday,
  status_changed_at: yesterday,
  ...extra,
});
const working = (t) => t.status === "running";
const text = (recap) => recap.runs.map((r) => (r.kind === "project" || r.kind === "agent" ? `<${r.name}>` : r.kind === "stat" ? `*${r.text}*` : r.text)).join("");
const recapOf = (threads, tasks = [], signals = {}) =>
  todayRecap({
    threads,
    tasks,
    signals,
    isWorking: working,
    projectName: (id) => ({ p1: "kybern", p2: "site" })[id],
    agentName: (kind) => ({ claude: "Claude Code", codex: "Codex" })[kind] ?? kind,
    now,
  });

test("tiles count threads by what they need: running, a request or failure, a finished turn not yet opened", () => {
  const signals = { unread: { done: true, pinnedDone: true }, pending: { asks: { own: "approval" } } };
  const threads = [
    thread("runs", { status: "running" }),
    thread("asks", { status: "awaiting-approval" }),
    thread("broke", { status: "failed" }),
    thread("done"),
    thread("pinnedDone", { pinned: true }),
    thread("quiet"),
  ];
  assert.deepEqual(homeCounts(threads, signals, working), { running: 1, needs: 2, review: 2 });
});

test("the greeting names the time of day, the date and one real count", () => {
  assert.equal(greeting(new Date(2026, 11, 6, 8)), "Good morning.");
  assert.equal(greeting(new Date(2026, 11, 6, 13)), "Good afternoon.");
  assert.equal(greeting(now), "Good evening.");
  assert.equal(greeting(new Date(2026, 11, 6, 2)), "Good evening.");
  assert.equal(dateSentence(now, "en-GB"), "Sunday 6 December.");
  assert.equal(greetingCount({ running: 0, needs: 1, review: 0 }, 4), "1 thread needs you.");
  assert.equal(greetingCount({ running: 0, needs: 0, review: 3 }, 2), "2 tasks to do.");
  assert.equal(greetingCount({ running: 2, needs: 0, review: 0 }, 0), null);
});

test("the recap says only what the threads and tasks show", () => {
  const threads = [
    thread("a", { created_at: today(9), updated_at: today(10) }),
    thread("b", { updated_at: today(11), status: "failed" }),
    thread("c", { updated_at: today(12), provider: { kind: "codex", instance: "default" } }),
    thread("d", { updated_at: today(13), project_id: "p2" }),
    thread("old"),
  ];
  const tasks = [
    task("t1", { status: "done", status_changed_at: today(15), runs: [{ started_at: today(14), ended_at: new Date(2026, 11, 6, 14, 14, 24).toISOString(), state: "completed" }] }),
    task("t2", { status: "todo" }),
    task("t3", { status: "inbox" }),
  ];
  assert.equal(
    text(recapOf(threads, tasks)),
    "*4* threads were active today, *1* of them new. Most of it went into <kybern>. <Claude Code> ran *3* of them. *1* thread stopped on an error. Agents spent *14m* on tasks. You finished *1* task today, *2* to go.",
  );
});

test("one project and one agent read as all of it; a quiet day says nothing", () => {
  const threads = [thread("a", { created_at: today(9), updated_at: today(10) }), thread("b", { created_at: today(9), updated_at: today(11) })];
  assert.equal(text(recapOf(threads)), "You started *2* threads today. All of it went into <kybern>. <Claude Code> ran all of them.");
  assert.equal(text(recapOf([thread("old")])), "");
});

test("Home's tasks put what needs a look first and keep today's finished ones, checked", () => {
  const tasks = [
    task("todo-low", { priority: 4 }),
    task("todo-urgent", { priority: 1 }),
    task("review", { status: "needs_review" }),
    task("done-today", { status: "done", status_changed_at: today(9) }),
    task("done-old", { status: "done" }),
    task("canceled", { status: "canceled" }),
  ];
  assert.deepEqual(homeTasks(tasks, now, 5).map((t) => t.id), ["review", "todo-urgent", "todo-low", "done-today"]);
});
