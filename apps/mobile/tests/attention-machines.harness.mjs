// One cold start of the phone over the real state layer (`state/runtime.ts`, `state/listState.ts`, the machine
// hub and the shared `threadAttention`), with a fake two-machine network: the Mac the phone is paired with
// ("mac", the primary) and fedora. `node --experimental-strip-types tests/attention-machines.harness.mjs <on|off> <dir>`
// prints Home's "needs you" threads as JSON. `<dir>` stands in for the phone's document folder: the offline
// cache of both machines and the list marks (the reader dismissed some failures earlier) are seeded there.
// `attention-machines.test.mjs` runs it with the Mac on and off.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { nativeModuleSource, seedSecure } from "./native-mocks.mjs";
import { PROTOCOL_VERSION } from "../../../packages/kybern-client/src/types.ts";

const [mode = "on", dir] = process.argv.slice(2);
if (!dir) throw new Error("usage: attention-machines.harness.mjs <on|off> <dir>");
const macOn = mode === "on";
mkdirSync(dir, { recursive: true });
globalThis.__docDir = dir;

const records = [
  { machineId: "mac", name: "Mac", routes: [{ kind: "direct_advertised", url: "http://mac.local" }], member: false },
  { machineId: "fedora", name: "fedora", routes: [{ kind: "direct_advertised", url: "https://fedora.example" }], member: false },
];
seedSecure({
  "kybern.ink.machines": JSON.stringify({ version: 1, records }),
  "kybern.ink.active": "mac",
  "kybern.ink.token.mac": "mac-token",
  "kybern.ink.token.fedora": "fedora-token",
});

const project = (id) => ({ id, name: id, path: `/${id}`, is_git: true, brief_in_all_threads: false, repo: { root_commit: `r-${id}` }, created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-01T00:00:00Z" });
const thread = (id, project_id, status, last_seq, day) => ({ id, project_id, last_seq, status, pinned: false, title: id, provider: { kind: "claude" }, updated_at: `2026-12-0${day}T00:00:00Z` });
export const MAC_THREADS = [
  thread("mac-failed-1", "kybern", "failed", 5, 1),
  thread("mac-failed-2", "kybern", "failed", 7, 2),
  thread("mac-approval", "kybern", "awaiting-approval", 3, 3),
  thread("mac-done", "kybern", "idle", 9, 4),
];
export const FEDORA_THREADS = [
  thread("fed-failed", "site", "failed", 4, 1),
  // Its delegated agent waits on an approval: `pending_child_request` in fedora's activity.
  thread("fed-child-waits", "site", "idle", 6, 2),
  thread("fed-idle", "site", "idle", 2, 3),
];
const FEDORA_ACTIVITY = [{ thread_id: "fed-child-waits", active_agents: 0, active_children: 1, pending_child_request: "approval" }];

// The phone's document folder: the offline cache of both machines (written on an earlier visit) and the list
// marks, where the reader dismissed the three failures and has not opened `mac-done` since its turn finished.
const cacheFile = join(dir, "kybern-machine-cache.json");
if (!existsSync(cacheFile))
  writeFileSync(
    cacheFile,
    JSON.stringify({
      v: 1,
      machines: [
        { machineId: "mac", savedAt: Date.parse("2026-12-05T00:00:00Z"), projects: [project("kybern")], threads: MAC_THREADS },
        { machineId: "fedora", savedAt: Date.parse("2026-12-05T00:00:00Z"), projects: [project("site")], threads: FEDORA_THREADS },
      ],
    }),
  );
const marks = join(dir, "kybern-list-mac.json");
if (!existsSync(marks))
  writeFileSync(
    marks,
    JSON.stringify({ unread: { "mac-done": true }, attentionDismissals: { "mac-failed-1": 5, "mac-failed-2": 7, "fed-failed": 4 }, projectOrder: [], olderOpen: {} }),
  );

const fileSystem = `export const Paths = { document: globalThis.__docDir };
  const fs = process.getBuiltinModule("node:fs");
  const path = process.getBuiltinModule("node:path");
  export class File {
    constructor(dir, name) { this.uri = path.join(dir, name); }
    get exists() { return fs.existsSync(this.uri); }
    create() { fs.writeFileSync(this.uri, ""); }
    textSync() { return fs.readFileSync(this.uri, "utf8"); }
    writeSync(text) { fs.writeFileSync(this.uri, text); }
    write(text) { fs.writeFileSync(this.uri, text); }
  }`;
globalThis.reconnectSubscribe = (subscribe, getSnapshot) => {
  subscribe(() => {});
  return getSnapshot();
};
registerHooks({
  resolve(specifier, context, next) {
    const source = specifier === "expo-file-system" ? fileSystem : nativeModuleSource(specifier);
    if (source) return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
    const url = specifier.startsWith(".") && context.parentURL ? new URL(specifier, context.parentURL) : null;
    if (url?.protocol === "file:" && !/\.[a-z]+$/i.test(url.pathname) && existsSync(fileURLToPath(url) + ".ts")) return { shortCircuit: true, url: url.href + ".ts" };
    return next(specifier, context);
  },
});

const sockets = [];
class Socket {
  readyState = 0;
  sent = [];
  constructor(url) {
    this.machine = url.includes("fedora") ? "fedora" : "mac";
    sockets.push(this);
    // The Mac is asleep: its socket fails at once, as a refused connection does. fedora answers.
    queueMicrotask(() => {
      if (this.machine === "mac" && !macOn) {
        this.readyState = 3;
        this.onerror?.({ message: "refused" });
        this.onclose?.({ code: 1006 });
      } else {
        this.readyState = 1;
        this.onopen?.();
      }
    });
  }
  close() {
    this.readyState = 3;
  }
  frame(value) {
    this.onmessage?.({ data: JSON.stringify(value) });
  }
  send(text) {
    const request = JSON.parse(text);
    this.sent.push(request);
    const fedora = this.machine === "fedora";
    let result;
    switch (request.method) {
      case "daemon.info":
        result = { protocol_version: PROTOCOL_VERSION, environment_id: this.machine, machine_id: this.machine, features: [] };
        break;
      case "events.subscribe":
        queueMicrotask(() => {
          this.frame({ jsonrpc: "2.0", id: request.id, result: { subscription_id: `s-${this.machine}`, head_seq: 10, replay_ready: true } });
          this.frame({ jsonrpc: "2.0", method: "events.ready", params: { subscription_id: `s-${this.machine}`, head_seq: 10 } });
        });
        return;
      case "providers.list":
        return;
      case "threads.list":
        result = request.params?.parent_thread_id
          ? { threads: [], head_seq: 10 }
          : request.params?.since_seq != null
            ? { threads: [], head_seq: 10 }
            : { threads: fedora ? FEDORA_THREADS : MAC_THREADS, activity: fedora ? FEDORA_ACTIVITY : [], head_seq: 10 };
        break;
      case "projects.list":
        result = { projects: [project(fedora ? "site" : "kybern")] };
        break;
      case "approvals.list":
        result = { approvals: [] };
        break;
      case "queue.list":
        result = { messages: [] };
        break;
      case "settings.get":
        result = { default_provider: "claude", providers: {} };
        break;
      default:
        result = {};
    }
    queueMicrotask(() => this.frame({ jsonrpc: "2.0", id: request.id, result }));
  }
}
globalThis.WebSocket = Socket;

const runtime = await import("../src/state/runtime.ts");
const listState = await import("../src/state/listState.ts");
const { homeCounts, homeBucket } = await import("../src/features/homeModel.ts");

await runtime.boot();
const hub = runtime.machineHub();
hub.subscribe(() => {});
const tick = () => new Promise(setImmediate);
const lists = () => runtime.listsOf(hub.view(), null);
// Settled: every machine's threads are listed (live or from the cache) and nothing changes for a few turns.
let last = "";
let still = 0;
for (let i = 0; i < 2000 && still < 50; i++) {
  await tick();
  const ids = lists().threads.map((t) => `${t.id}:${t.status}`).sort().join(",");
  const now = ids + JSON.stringify(listState.attentionSignals());
  still = ids.split(",").length === MAC_THREADS.length + FEDORA_THREADS.length && now === last ? still + 1 : 0;
  last = now;
}
const view = lists();
const signals = listState.attentionSignals();
const working = () => false;
const needs = view.threads.filter((t) => homeBucket(t, signals, false) === "needs").map((t) => t.id).sort();
const offline = view.threads.filter((t) => view.machineOfThread(t.id)?.offline).map((t) => t.id).sort();
process.stdout.write(
  JSON.stringify({ mode, count: homeCounts(view.threads, signals, working).needs, needs, offline, listed: view.threads.length }) + "\n",
);
process.exit(0);
