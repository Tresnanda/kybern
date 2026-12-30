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
      case "approvals.list": result = { approvals: other ? [{ id: "env-card", thread_id: "child", kind: "tool", tool_name: "kybern_sandbox_env_files", title: "Copy env files" }] : [] }; break;
      case "approvals.respond": if (!other) return void queueMicrotask(() => this.fail(request)); result = {}; break;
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

test("an agent's card on fedora, answered from Activity on a phone paired with the Mac", async (t) => {
  const previousSocket = globalThis.WebSocket;
  globalThis.WebSocket = Socket;
  t.after(() => { unsubscribers.forEach(fn => fn()); runtime.connect(null); runtime.resetMachineHub(); globalThis.WebSocket = previousSocket; });
  await runtime.boot();
  const host = sockets.find(s => s.machine === "host");
  host.open(); await tick(); host.subscribe("s"); await tick(); host.ready(); await tick();
  const other = sockets.find(s => s.machine === "other");
  other.open(); await tick();
  const hub = runtime.machineHub();
  hub.subscribe(() => {});
  await until(() => runtime.getState().approvals.length > 0);
  assert.deepEqual(runtime.getState().approvals.map(a => a.id), ["env-card"], "Activity lists fedora's agent card");
  let failed = null;
  await runtime.respondApproval({ id: "env-card", thread_id: "child" }, { decision: "deny" }).catch(e => { failed = e; });
  assert.equal(failed, null, "the answer is accepted");
  assert.equal(runtime.machineNameFor({ thread_id: "child" }), "fedora", "the card names the machine that asked");
  const toHost = host.sent.filter(r => r.method === "approvals.respond").length;
  const toOther = other.sent.filter(r => r.method === "approvals.respond").length;
  assert.equal(toHost, 0, "the Mac never hears of it");
  assert.equal(toOther, 1, "the answer should reach fedora");
});
