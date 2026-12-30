import assert from "node:assert/strict";
import test from "node:test";
import { greeting, homeBento, homeCaption, homeCounts } from "../src/features/homeModel.ts";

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

test("Home counts threads by what they need: running, a request or failure, a finished turn not yet opened", () => {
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

test("the bento: the hero names who waits and the newest such thread; logos are distinct harnesses, newest first", () => {
  const signals = { unread: { done: true }, pending: { asks: { own: "approval" } } };
  const threads = [
    thread("asks", { title: "Fix the login redirect", status: "awaiting-approval", provider: { kind: "codex", instance: "a" } }),
    thread("broke", { status: "failed", provider: { kind: "claude-code", instance: "b" } }),
    thread("broke-too", { status: "failed", provider: { kind: "codex", instance: "c" } }),
    thread("runs", { status: "running", provider: { kind: "cursor", instance: "d" } }),
    thread("done"),
    thread("quiet"),
  ];
  const bento = homeBento(threads, signals, working, []);
  assert.equal(bento.needs.count, 3);
  assert.deepEqual(bento.needs.marks, ["codex", "claude-code"]);
  assert.equal(bento.needs.top, "Fix the login redirect");
  assert.equal(bento.needs.spoken, "3 threads need you, Codex and Claude Code. Newest: Fix the login redirect");
  assert.equal(bento.running.count, 1);
  assert.deepEqual(bento.running.marks, ["cursor"]);
  assert.equal(bento.running.spoken, "1 thread running, Grok Build");
  assert.equal(bento.review.spoken, "1 thread to review");
});

test("the bento's quiet tiles say so, with nothing to name", () => {
  const bento = homeBento([thread("quiet")], { unread: {}, pending: {} }, working, []);
  assert.deepEqual(bento.needs, { count: 0, marks: [], top: null, spoken: "Nothing needs you" });
  assert.equal(bento.running.spoken, "No threads running");
  assert.equal(bento.review.spoken, "Nothing to review");
  assert.deepEqual(bento.activity, { count: 0, threads: 0, line: null, spoken: "Activity, idle" });
});

test("Activity counts agents, processes and monitors in the space's threads only", () => {
  const activity = [
    { thread_id: "a", active_agents: 1, active_processes: 2, active_monitors: 0 },
    { thread_id: "b", active_agents: 1, active_processes: 0, active_monitors: 1 },
    { thread_id: "elsewhere", active_agents: 5, active_processes: 0, active_monitors: 0 },
  ];
  const bento = homeBento([thread("a"), thread("b")], { unread: {}, pending: {} }, working, activity);
  assert.equal(bento.activity.count, 5);
  assert.equal(bento.activity.line, "2 agents · 2 processes · 1 monitor");
  assert.equal(bento.activity.spoken, "Activity, 2 agents, 2 processes and 1 monitor at work");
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


test("leaving Home sets no state, so a pressed row's page slides in without Home rendering again", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../app/index.tsx", import.meta.url), "utf8");
  const focus = source.slice(source.indexOf("useFocusEffect("), source.indexOf("useFocusEffect(") + 600);
  const blur = focus.slice(focus.indexOf("return () =>"), focus.indexOf("};", focus.indexOf("return () =>")));
  assert.ok(blur.includes("focused.current = false"));
  assert.doesNotMatch(blur, /\bset[A-Z]\w*\(/, "a state update on blur re-renders Home during the push");
});
