// A delegated agent's card on another machine, answered from Activity before its thread was opened.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { nativeModuleSource, seedSecure } from "./native-mocks.mjs";
import { PROTOCOL_VERSION } from "../../../packages/kybern-client/src/types.ts";
const records = [
  { machineId: "host", name: "Mac", routes: [{ kind: "direct_advertised", url: "http://localhost" }], member: false },
  { machineId: "other", name: "fedora", routes: [{ kind: "direct_advertised", url: "https://other.example" }], member: false },
];
seedSecure({ "kybern.ink.machines": JSON.stringify({ version: 1, records }), "kybern.ink.active": "host", "kybern.ink.token.host": "fixture", "kybern.ink.token.other": "other-token" });
const unsubscribers = [];
globalThis.reconnectSubscribe = (subscribe, getSnapshot) => { unsubscribers.push(subscribe(() => {})); return getSnapshot(); };
registerHooks({ resolve(specifier, context, next) {
  const source = nativeModuleSource(specifier);
  if (source) return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
  const url = specifier.startsWith(".") && context.parentURL ? new URL(specifier, context.parentURL) : null;
  if (url?.protocol === "file:" && !/\.[a-z]+$/i.test(url.pathname) && existsSync(fileURLToPath(url) + ".ts")) return { shortCircuit: true, url: url.href + ".ts" };
  return next(specifier, context);
} });
const runtime = await import("../src/state/runtime.ts");
const sockets = [];
const project = (id) => ({ id, name: id, path: `/${id}`, is_git: true, brief_in_all_threads: false, repo: { root_commit: `r-${id}` }, created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z" });
const entry = (id, project_id) => ({ id, project_id, last_seq: 1, status: "running", pinned: false, title: id, provider: { kind: "codex" }, updated_at: "2026-10-03T00:00:00Z" });
const card = (id, thread_id, tool_name, input = {}) => ({ id, thread_id, turn_id: "t", tool_name, input, summary: id, suggestions: [], created_at: "2026-10-03T00:00:00Z" });
const boat = { project_id: "p", service: "boat" };
/** What waits on each machine. The daemon closes only the card it is answered on. */
const waiting = {
  host: [card("agents-mac", "mac-child", "kybern_sandbox_agents", boat)],
  other: [card("env-card", "child", "kybern_sandbox_env_files"), ...["agents-1", "agents-2", "agents-3"].map((id) => card(id, `${id}-thread`, "kybern_sandbox_agents", boat))],
};
class Socket {
  readyState = 0; sent = []; url;
  constructor(url) { this.url = url; this.machine = url.includes("other") ? "other" : "host"; sockets.push(this); }
  open() { this.readyState = 1; this.onopen?.(); }
  close() { this.readyState = 3; }
  frame(value) { this.onmessage?.({ data: JSON.stringify(value) }); }
  reply(request, result) { this.frame({ jsonrpc: "2.0", id: request.id, result }); }
  fail(request) { this.frame({ jsonrpc: "2.0", id: request.id, error: { code: -32004, message: "not found: approval" } }); }
  send(text) {
    const request = JSON.parse(text); this.sent.push(request);
    const other = this.machine === "other";
    let result;
    switch (request.method) {
      case "daemon.info": result = { protocol_version: PROTOCOL_VERSION, environment_id: this.machine, machine_id: this.machine, features: other ? ["network.v1"] : [] }; break;
      case "events.subscribe": return void (other && queueMicrotask(() => this.reply(request, { subscription_id: "o", head_seq: 1, replay_ready: true })));
      case "providers.list": return;
      // The parent is listed; its delegated agent is not (threads.list leaves children out).
      case "threads.list": result = other
        ? { threads: [entry("parent", "o1")], activity: [{ thread_id: "parent", active_agents: 1, active_processes: 0, active_monitors: 0, pending_child_request: "question" }] }
        : { threads: [entry("thread", "project")] }; break;
      case "projects.list": result = { projects: [project(other ? "o1" : "project")] }; break;
      case "approvals.list": result = { approvals: waiting[this.machine] }; break;
      case "approvals.respond": {
        const { approval_id } = request.params;
        if (!waiting[this.machine].some((a) => a.id === approval_id)) return void queueMicrotask(() => this.fail(request));
        waiting[this.machine] = waiting[this.machine].filter((a) => a.id !== approval_id);
        result = {}; break;
      }
      case "queue.list": result = { messages: [] }; break;
      case "settings.get": result = { default_provider: "codex", providers: {} }; break;
      default: result = {};
    }
    queueMicrotask(() => this.reply(request, result));
  }
  subscribe(id) { this.reply(this.sent.find(r => r.method === "events.subscribe"), { subscription_id: id, head_seq: 1, replay_ready: true }); }
  ready() { this.frame({ jsonrpc: "2.0", method: "events.ready", params: { subscription_id: "s", head_seq: 1 } }); }
}
/** The app notices the other machine's lists in its own time; wait for the card, not for a clock. */
const until = async (met) => { while (!met()) await new Promise(setImmediate); };
const tick = async () => { for (let i = 0; i < 10; i++) await new Promise(setImmediate); };

const socketOf = (machine) => sockets.find((s) => s.machine === machine);
const answeredOn = (machine) => socketOf(machine).sent.filter((r) => r.method === "approvals.respond").map((r) => r.params.approval_id);

test("a phone paired with the Mac answers fedora's agents", async (t) => {
  const previousSocket = globalThis.WebSocket;
  globalThis.WebSocket = Socket;
  t.after(() => { unsubscribers.forEach(fn => fn()); runtime.connect(null); runtime.resetMachineHub(); globalThis.WebSocket = previousSocket; });
  await runtime.boot();
  const host = socketOf("host");
  host.open(); await tick(); host.subscribe("s"); await tick(); host.ready(); await tick();
  socketOf("other").open(); await tick();
  runtime.machineHub().subscribe(() => {});
  await until(() => runtime.getState().approvals.length === 5);

  await t.test("an agent's card in Activity goes to the machine that asked", async () => {
    await runtime.respondApproval({ id: "env-card", thread_id: "child" }, { decision: "deny" });
    assert.equal(runtime.machineNameFor({ thread_id: "child" }), "fedora", "the card names the machine that asked");
    assert.deepEqual(answeredOn("other"), ["env-card"]);
    assert.deepEqual(answeredOn("host"), [], "the Mac never hears of it");
  });

  await t.test("allowing sandboxes once answers the one agent", async () => {
    await runtime.respondApproval({ id: "agents-1", thread_id: "agents-1-thread" }, { decision: "allow_once" });
    assert.deepEqual(answeredOn("other").slice(1), ["agents-1"]);
  });

  await t.test("allowing them for the project answers its other agents on that machine too", async () => {
    await runtime.respondApproval({ id: "agents-2", thread_id: "agents-2-thread" }, { decision: "allow_always" });
    assert.deepEqual(answeredOn("other").slice(2), ["agents-2", "agents-3"]);
    assert.deepEqual(answeredOn("host"), [], "the Mac keeps its own answer for the project");
    assert.deepEqual(runtime.getState().approvals.map((a) => a.id), ["agents-mac"]);
  });
});
