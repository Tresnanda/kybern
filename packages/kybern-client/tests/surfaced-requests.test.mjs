import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { alsoAnswered, needInputLabel, onePerQuestion, PendingRequestBook, surfacedRequests, threadWaits, topmostThreadId } from "../src/surfacedRequests.ts";
import { pendingKind } from "../src/userInput.ts";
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

const card = (id, thread, at, tool_name, input = {}) => ({ ...ask(id, thread, at).approval, tool_name, input });

test("what a thread waits for comes from its oldest request: a question, or an approval", () => {
  const waits = threadWaits([card("r2", "a", 2, "Bash"), card("r1", "a", 1, "AskUserQuestion"), card("r3", "b", 3, "Bash"), card("r4", "grand", 4, "kybern_sandbox_env_files")]);
  assert.deepEqual(waits.get("a"), { kind: "question", since: Date.parse("2026-12-30T10:00:01Z") });
  assert.equal(waits.get("b").kind, "approval");
  assert.equal(waits.get("grand").kind, "question");
  assert.equal(waits.get("main"), undefined);
});

test("the daemon and the apps agree on which cards are questions", () => {
  const read = (file) => readFileSync(new URL(`../../../crates/kybern-protocol/src/${file}`, import.meta.url), "utf8");
  const sources = ["model.rs", "provision.rs", "sandbox_cost.rs", "sandbox_setup.rs", "user_input.rs"].map(read).join("\n");
  const named = new Map([...sources.matchAll(/pub const (\w+): &str = "([^"]+)";/g)].map(([, name, value]) => [name, value]));
  const body = /pub fn is_user_input_tool[^{]*\{([\s\S]*?)\n\}/.exec(sources)[1];
  const tools = [...body.matchAll(/"([^"]+)"|(?:crate::)?([A-Z_]{4,})/g)].map(([, text, constant]) => text ?? named.get(constant));
  assert.ok(tools.length > 15 && tools.every(Boolean), "every name in the daemon's list is known here");
  for (const tool_name of tools) assert.equal(pendingKind({ tool_name, input: {} }), tool_name === "kybern_request_permission" ? "approval" : "question", tool_name);
  assert.equal(pendingKind({ tool_name: "kybern_sandbox_agents", input: {} }), "approval");
});

test("one card per question: the same sandbox's limit, the same project's agents, on one machine", () => {
  const limit = (id, thread, at, box_id) => card(id, thread, at, "kybern_sandbox_limit", { box_id });
  const agents = (id, thread, at, service = "boat") => card(id, thread, at, "kybern_sandbox_agents", { project_id: "p", service });
  const pending = [limit("l2", "b", 2, "box"), limit("l1", "a", 1, "box"), limit("l3", "a", 3, "other-box"), agents("s1", "a", 4), agents("s2", "b", 5), agents("s3", "b", 6, "instabox"), card("c1", "a", 7, "Bash"), card("c2", "a", 8, "Bash")];
  assert.deepEqual(onePerQuestion(pending, () => "m1").map((a) => a.id), ["l1", "l3", "s1", "s3", "c1", "c2"]);
  // Another machine keeps its own answer, so it asks for itself.
  assert.deepEqual(onePerQuestion([agents("s1", "a", 4), agents("s2", "b", 5)], (a) => a.thread_id).map((a) => a.id), ["s1", "s2"]);
});

test("allowing sandboxes for a project settles the same question elsewhere; once or a no does not", () => {
  const agents = (id, project_id) => card(id, "a", 1, "kybern_sandbox_agents", { project_id, service: "boat" });
  const pending = [agents("s1", "p"), agents("s2", "p"), agents("s3", "q"), card("c", "a", 1, "Bash")];
  const also = (decision) => alsoAnswered(pending[0], { decision }, pending).map((a) => a.id);
  assert.deepEqual(also("allow_always"), ["s2"]);
  assert.deepEqual(also("allow_once"), []);
  assert.deepEqual(also("deny"), []);
  assert.deepEqual(alsoAnswered(pending[3], { decision: "allow_always" }, pending), [], "a command's rule is the harness's own");
});
