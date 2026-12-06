import assert from "node:assert/strict";
import test from "node:test";
import { activityCount, greeting, homeCaption, homeCounts, projectState, stripSpoken } from "../src/features/homeModel.ts";

const now = new Date(2026, 11, 6, 19, 30);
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
const working = (t) => t.status === "running";

test("the strip counts threads by what they need: running, a request or failure, a finished turn not yet opened", () => {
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

test("Activity counts agents, processes and monitors in the space's threads only", () => {
  const activity = [
    { thread_id: "a", active_agents: 1, active_processes: 2, active_monitors: 0 },
    { thread_id: "b", active_agents: 0, active_processes: 0, active_monitors: 1 },
    { thread_id: "elsewhere", active_agents: 5, active_processes: 0, active_monitors: 0 },
  ];
  assert.equal(activityCount(activity, new Set(["a", "b"])), 4);
  assert.equal(stripSpoken("activity", 1), "Activity, 1 agent or process at work");
  assert.equal(stripSpoken("needs", 3), "3 threads need you");
  assert.equal(stripSpoken("review", 0), "0 threads to review");
});

test("the greeting names the time of day; the caption the date and one real count", () => {
  assert.equal(greeting(new Date(2026, 11, 6, 8)), "Good morning");
  assert.equal(greeting(new Date(2026, 11, 6, 13)), "Good afternoon");
  assert.equal(greeting(now), "Good evening");
  assert.equal(greeting(new Date(2026, 11, 6, 2)), "Good evening");
  assert.equal(homeCaption(now, { running: 0, needs: 1, review: 0 }, 4, "en-GB"), "Sunday 6 December · 1 thread needs you");
  assert.equal(homeCaption(now, { running: 0, needs: 0, review: 3 }, 2, "en-GB"), "Sunday 6 December · 2 tasks to do");
  assert.equal(homeCaption(now, { running: 2, needs: 0, review: 0 }, 0, "en-GB"), "Sunday 6 December");
});

test("a project card names its most urgent state, else Idle", () => {
  assert.equal(projectState({ running: 2, needs: 1, review: 0 }).text, "1 needs you");
  assert.equal(projectState({ running: 2, needs: 0, review: 4 }).text, "2 running");
  assert.equal(projectState({ running: 0, needs: 0, review: 1 }).spoken, "1 thread to review");
  assert.equal(projectState({ running: 0, needs: 0, review: 0 }).text, "Idle");
});
