import assert from "node:assert/strict";
import test from "node:test";
import { launchOf } from "../src/state/launchState.ts";

const at = "2026-12-25T16:50:35Z";
const child = (id, status, extra = {}) => ({
  id, title: id, status: "idle", created_at: at, updated_at: at,
  delegation: { task_id: `task-${id}`, operation_id: `op-${id}`, status, started_at: at }, ...extra,
});
// Codex answers with the whole call item, the brief included, so its result is over 2 KB and arrives omitted.
const codex = (body) => ({ type: "dynamicToolCall", arguments: { task: "Long brief. ".repeat(300) }, contentItems: [{ type: "inputText", text: JSON.stringify(body) }], success: true });
const launched = (id, extra = {}) => codex({ task_id: `task-${id}`, thread_id: id, title: id, status: "running", ...extra });
const call = { complete: true, isError: false, output: null };
const none = new Map();

test("a finished agent reads Done once its call's omitted result is fetched", () => {
  const children = [child("a", "completed")];
  assert.equal(launchOf(call, children, none).state.word, "Working", "nothing names the agent yet");
  const launch = launchOf(call, children, none, launched("a"));
  assert.equal(launch.state.word, "Done");
  assert.equal(launch.child, children[0]);
});

test("a result that came with the call needs no fetch, and a running agent still says Working", () => {
  assert.equal(launchOf({ ...call, output: launched("a") }, [child("a", "failed")], none).state.word, "Failed");
  assert.equal(launchOf({ ...call, output: launched("a") }, [child("a", "running")], none).state.word, "Working");
});

test("an agent on another machine is found by its task when the call returned before it had a thread", () => {
  const result = launched("pc", { thread_id: null, machine: { id: "m1", name: "Windows PC" } });
  const launch = launchOf(call, [child("other", "running"), child("pc", "completed")], none, result);
  assert.equal(launch.child?.id, "pc");
  assert.equal(launch.state.word, "Done");
});

test("without the agent's thread, the computer's record decides, then the status the call returned", () => {
  const record = { task_id: "task-a", state: "completed", info: {}, updated_at: at };
  assert.equal(launchOf(call, [], new Map([["task-a", record]]), launched("a")).state.word, "Done");
  assert.equal(launchOf(call, [], none, launched("a", { status: "completed" })).state.word, "Done");
});

test("a call that failed or has not returned says so", () => {
  assert.equal(launchOf({ complete: true, isError: true }, [], none).state.word, "Failed");
  assert.equal(launchOf({ complete: false, isError: false }, [], none).state.word, "Starting");
});
