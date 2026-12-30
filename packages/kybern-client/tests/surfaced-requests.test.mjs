import assert from "node:assert/strict";
import test from "node:test";
import { needInputLabel, PendingRequestBook, surfacedRequests, topmostThreadId } from "../src/surfacedRequests.ts";
import { defaultEnvFiles, isUsualEnvFile } from "../src/sandboxes.ts";

const delegation = (parent) => ({ task_id: "t", parent_thread_id: parent, depth: 1, role: "general", workspace: "sandbox", status: "running" });
const threads = {
  main: { id: "main", title: "Fix login" },
  other: { id: "other", title: "Another thread" },
  a: { id: "a", title: "Parser audit", parent_thread_id: "main", delegation: delegation("main") },
  b: { id: "b", title: "Tests", parent_thread_id: "main", delegation: delegation("main") },
  grand: { id: "grand", title: "Lint pass", parent_thread_id: "a", delegation: delegation("a") },
  gone: { id: "gone", title: "Archived", status: "archived", parent_thread_id: "main", delegation: delegation("main") },
  sub: { id: "sub", title: "Explore", parent_thread_id: "main", subagent: { status: "running" } },
  elsewhere: { id: "elsewhere", title: "On the PC", delegation: delegation("main"), origin: { machine_id: "m2", machine_name: "PC", thread_id: "main", operation_id: "o", kind: "delegation", permission_cap: "default" } },
};
const lookup = (id) => threads[id];
const ask = (id, thread, at) => ({ approval: { id, thread_id: thread, turn_id: "t", tool_name: "bash", input: {}, summary: "", suggestions: [], created_at: `2026-12-30T10:00:0${at}Z` } });

test("an agent's request surfaces in the thread the person started, at any depth, oldest first", () => {
  const pending = [ask("r3", "b", 3), ask("r1", "grand", 1), ask("own", "main", 0), ask("r2", "a", 2), ask("x", "other", 0)];
  const shown = surfacedRequests("main", pending, lookup);
  assert.deepEqual(shown.map((request) => request.approval.id), ["r1", "r2", "r3"]);
  // Whose it is: the agent that asked, not the one that delegated it.
  assert.equal(shown[0].owner.title, "Lint pass");
  // A thread of its own shows its agents' requests too, but none of its parent's.
  assert.deepEqual(surfacedRequests("a", pending, lookup).map((request) => request.approval.id), ["r1"]);
  assert.deepEqual(surfacedRequests("other", pending, lookup), []);
});

test("the agent the person asked for comes first", () => {
  const pending = [ask("r1", "a", 1), ask("r2", "b", 2), ask("r3", "b", 3)];
  assert.deepEqual(surfacedRequests("main", pending, lookup, "b").map((request) => request.approval.id), ["r2", "r3", "r1"]);
});

test("archived agents and provider subagents surface nothing; a child on another machine does", () => {
  const pending = [ask("g", "gone", 1), ask("s", "sub", 2), { ...ask("e", "elsewhere", 3), machineId: "m2" }];
  const shown = surfacedRequests("main", pending, lookup);
  assert.deepEqual(shown.map((request) => [request.approval.id, request.machineId]), [["e", "m2"]]);
});

test("the topmost thread is the one the person started", () => {
  assert.equal(topmostThreadId("grand", lookup), "main");
  assert.equal(topmostThreadId("main", lookup), "main");
  assert.equal(topmostThreadId("elsewhere", lookup), "main");
  // An ancestor nobody knows stops the walk at the last known thread.
  assert.equal(topmostThreadId("lost", (id) => (id === "lost" ? { id, parent_thread_id: "nowhere" } : undefined)), "lost");
});

test("answered anywhere or gone with its thread, a request leaves the book", () => {
  const book = new PendingRequestBook();
  book.reset([ask("r1", "a", 1).approval, ask("r2", "b", 2).approval]);
  const before = book.list();
  assert.equal(book.list(), before, "the same array until something changes");
  assert.equal(book.apply({ kind: "approval_resolved", thread_id: "a", approval_id: "r1" }), true);
  assert.equal(book.apply({ kind: "approval_resolved", thread_id: "a", approval_id: "r1" }), false);
  assert.equal(book.apply({ kind: "approval_requested", thread_id: "a", approval: ask("r4", "a", 4).approval }), true);
  assert.equal(book.apply({ kind: "thread_archived", thread_id: "b" }), true);
  assert.deepEqual(book.list().map((approval) => approval.id), ["r4"]);
  assert.equal(book.apply({ kind: "thread_updated", thread_id: "a", thread: { id: "a", status: "archived" } }), true);
  assert.deepEqual(book.list(), []);
});

test("only the env files a project normally runs with start ticked", () => {
  for (const path of [".env", ".env.local", ".env.development", ".env.development.local", "apps/web/.env", "api/.env.local"]) assert.equal(isUsualEnvFile(path), true, path);
  for (const path of [".env.production", ".env.keys", ".env.test", "apps/web/.env.staging", "env", ".envrc"]) assert.equal(isUsualEnvFile(path), false, path);
  // An older daemon marks every file allowed: the card ticks by name anyway.
  const files = [".env", ".env.production", "web/.env.local"].map((path) => ({ path, size: 10, allowed: true }));
  assert.deepEqual(defaultEnvFiles({ env_files: files }), [".env", "web/.env.local"]);
});

test("the agents list says how many need input", () => {
  assert.equal(needInputLabel(1), "1 needs input");
  assert.equal(needInputLabel(3), "3 need input");
});
