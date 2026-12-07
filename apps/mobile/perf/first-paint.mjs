// First-paint harness (round 9, 2026-12): the phone's state layer in Node against a fake daemon with network
// latency, SecureStore delayed per call (Android Keystore) and expo-sqlite played by node:sqlite.
//
//   node perf/first-paint.mjs [--rtt 80] [--secure 25] [--runs 5]
//
// A seed process opens a thread and writes the phone's caches (the list cache files and the transcript database)
// into a scratch folder; each measured run is a fresh process that boots from them, the way a cold start reads
// the files of the previous session. Times are milliseconds from `boot()` (or from the open of a thread) to:
//   cached   the first non-empty content a screen can draw (from the phone's copies)
//   fresh    the same content after the daemon answered
// Rendering is not measured here (no React Native in Node); see the perf note for what that leaves out.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { registerHooks, createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nativeModuleSource } from "../tests/native-mocks.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : fallback;
};
const RTT = Number(option("rtt", 80));
// Throughput of the path to the daemon (Tailscale over mobile data or a relay is often 5–20 Mbit/s).
const MBPS = Number(option("mbps", 10));
const SECURE_MS = Number(option("secure", 25));
const RUNS = Number(option("runs", 5));
const role = option("role", "main");
const here = path.dirname(fileURLToPath(import.meta.url));

if (role === "main") {
  const dir = mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), "kybern-first-paint-"));
  const run = (r) => {
    const out = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", fileURLToPath(import.meta.url), "--role", r, "--dir", dir, "--rtt", String(RTT), "--secure", String(SECURE_MS), "--mbps", String(MBPS)], { encoding: "utf8" });
    if (out.status !== 0) throw new Error(`${r} failed:\n${out.stdout}\n${out.stderr}`);
    return JSON.parse(out.stdout.trim().split("\n").at(-1));
  };
  try {
    run("seed");
    const results = [];
    for (let i = 0; i < RUNS; i++) results.push(run("measure"));
    const median = (key) => {
      const values = results.map((r) => r[key]).filter((v) => typeof v === "number").sort((a, b) => a - b);
      return values.length ? Math.round(values[Math.floor(values.length / 2)] * 10) / 10 : "–";
    };
    console.log(`RTT ${RTT} ms, ${MBPS} Mbit/s, SecureStore ${SECURE_MS} ms per call, median of ${RUNS} cold processes`);
    for (const key of Object.keys(results[0])) console.log(`${key.padEnd(34)} ${median(key)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  process.exit(0);
}

// ---- a child process: seed or measure ----

const dir = option("dir");
const require = createRequire(import.meta.url);
const expoRequire = createRequire(require.resolve("expo/package.json"));
const { WebSocketServer, WebSocket: WsSocket } = createRequire(expoRequire.resolve("@expo/cli/package.json"))("ws");
globalThis.__fp = { dir, WsSocket, SECURE_MS };
let t0 = performance.now();
const now = () => Math.round((performance.now() - t0) * 10) / 10;

// The fake daemon: one machine, 6 projects, 300 threads, 40 notes, 60 tasks, a 60-turn first page.
const at = "2026-12-01T00:00:00Z";
const environment = "30000000-0000-4000-8000-000000000001";
const projects = Array.from({ length: 6 }, (_, i) => ({ id: `p${i}`, name: `project-${i}`, path: `/w/p${i}`, is_git: true, created_at: at, updated_at: at }));
const threads = Array.from({ length: 300 }, (_, i) => ({
  id: `t${i}`, project_id: `p${i % 6}`, title: `Thread ${i} about something worth reading`, provider: { kind: "codex", instance: "default" },
  permission_mode: "supervised", status: i < 3 ? "running" : "idle", cwd: "/w", pinned: i === 5, created_at: at,
  updated_at: new Date(Date.parse(at) - i * 60_000).toISOString(), last_seq: 1000 + i,
}));
const transcript = (threadId) => {
  const rows = [];
  for (let turn = 1; turn <= 60; turn++) {
    const base = { turn_id: `${threadId}-turn-${turn}`, at, origin: { kind: "root" } };
    const push = (entry) => rows.push({ ...base, seq: rows.length + 1, ...entry });
    push({ role: "user", id: `u${turn}`, message: { parts: [{ type: "text", text: `Question ${turn}: can you check the loading path again?` }] } });
    for (let k = 0; k < 3; k++) push({ role: "tool_call", call: { id: `c${turn}-${k}`, name: "read_file", input: { path: `src/state/file-${k}.ts` } }, output: "x".repeat(600), complete: true, is_error: false });
    push({ role: "assistant", id: `a${turn}`, text: `## Reply ${turn}\n\n` + "The list paints from the phone's copy, then the daemon's answer reconciles it in place. ".repeat(8) + "\n\n```ts\nconst x = 1;\n```", complete: true });
    push({ role: "turn_summary", stop_reason: "completed", usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }, cost_usd: null, duration_ms: 1000, terminal_message_id: `a${turn}` });
  }
  return rows;
};
const notes = Array.from({ length: 40 }, (_, i) => ({ id: `n${i}`, title: `Note ${i}`, preview: "Some text", pinned: false, project_id: null, created_at: at, updated_at: at }));
const tasks = Array.from({ length: 60 }, (_, i) => ({ id: `k${i}`, title: `Task ${i}`, status: "todo", priority: "medium", project_id: null, created_at: at, updated_at: at }));
const served = {};
const server = new WebSocketServer({ port: 0, verifyClient: (_info, done) => setTimeout(() => done(true), RTT * 1.5) });
server.on("connection", (socket) => {
  socket.on("message", (raw) => {
    const { id, method, params } = JSON.parse(raw.toString());
    // One socket delivers in order: a message never overtakes the one sent before it.
    const send = (value) => {
      const text = JSON.stringify(value);
      // (and arrives in a task of its own, as React Native delivers each message)
      const due = Math.max((socket.due ?? 0) + 1, performance.now() + RTT + text.length / (MBPS * 125));
      socket.due = due;
      setTimeout(() => socket.readyState === 1 && socket.send(text), due - performance.now());
    };
    const reply = (result) => {
      served[method] ??= now();
      send({ jsonrpc: "2.0", id, result });
    };
    switch (method) {
      case "daemon.info":
        return reply({ version: "0.28.6", protocol_version: 1, environment_id: environment, hostname: "mac", os: "macos", arch: "arm64", data_dir: "/d", scopes: ["orchestration.read", "orchestration.operate"], started_at: at, features: [] });
      case "events.subscribe": {
        const subscription_id = `s${id}`;
        // A thread resumed from its cursor: the daemon answers a big gap with a first page (`gap_snapshot`).
        if (params?.thread_id) {
          served[`resume ${params.thread_id}`] = now();
          const thread = threads.find((t) => t.id === params.thread_id);
          const snapshot = { thread: { ...thread, last_seq: 1000 }, transcript: transcript(params.thread_id).slice(-60), pending_approvals: [], pending_questions: [], runtime_tasks: [], provider_commands: [], provider_usage: {}, as_of_seq: 5000, next_before_seq: 1 };
          reply({ subscription_id, head_seq: 5000, replay_ready: true, ...(params.after_seq < 1000 && params.gap_snapshot ? { snapshot } : {}) });
          return send({ jsonrpc: "2.0", method: "events.ready", params: { subscription_id, head_seq: 5000 } });
        }
        reply({ subscription_id, head_seq: 5000, replay_ready: true });
        return send({ jsonrpc: "2.0", method: "events.ready", params: { subscription_id, head_seq: 5000 } });
      }
      case "projects.list": return reply({ projects });
      case "threads.list": return reply({ threads: params?.since_seq != null ? [] : threads, activity: [], head_seq: 5000 });
      case "approvals.list": return reply({ approvals: [] });
      case "queue.list": return reply({ messages: [] });
      case "providers.list": return reply({ providers: [] });
      case "settings.get": return reply({ default_provider: "codex", providers: {}, default_permission_mode: "supervised", worktrees_default: false });
      case "notes.list": return reply({ notes });
      case "tasks.items.list": return reply({ tasks });
      case "threads.get": {
        const thread = threads.find((t) => t.id === params.thread_id);
        served[`threads.get ${params.thread_id}`] = now();
        return reply({ thread: { ...thread, last_seq: 1000 }, transcript: transcript(params.thread_id), pending_approvals: [], pending_questions: [], runtime_tasks: [], provider_commands: [], provider_usage: {}, as_of_seq: 5000, next_before_seq: null });
      }
      default:
        return send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
    }
  });
});
await new Promise((resolve) => server.once("listening", resolve));
const url = `ws://127.0.0.1:${server.address().port}/ws`;

// ---- native modules ----
const record = { machineId: environment, name: "mac", routes: [{ kind: "direct_advertised", url: url.replace(/^ws/, "http").replace(/\/ws$/, "") }], member: true };
const sources = {
  "react-native": 'export const Platform = { OS: "android" }; export const AppState = { addEventListener(_e, fn) { (globalThis.__fp.appState ??= []).push(fn); } };',
  "expo-secure-store": `const items = globalThis.__fp.secure;
    const wait = () => new Promise((r) => setTimeout(r, globalThis.__fp.SECURE_MS));
    export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = "t";
    export async function setItemAsync(k, v) { await wait(); items.set(k, v); }
    export async function getItemAsync(k) { await wait(); return items.get(k) ?? null; }
    export async function deleteItemAsync(k) { await wait(); items.delete(k); }`,
  "expo-file-system": `import fs from "node:fs"; import path from "node:path";
    export const Paths = { document: globalThis.__fp.dir };
    export class File {
      constructor(dir, name) { this.path = path.join(dir, name); }
      get exists() { return fs.existsSync(this.path); }
      create() { fs.writeFileSync(this.path, ""); }
      write(t) { fs.writeFileSync(this.path, t); }
      writeSync(t) { fs.writeFileSync(this.path, t); }
      textSync() { return fs.readFileSync(this.path, "utf8"); }
      async text() { return fs.readFileSync(this.path, "utf8"); }
    }`,
  // expo-sqlite over node:sqlite: the async API answers on a later tick, as the native module does.
  "expo-sqlite": `import { DatabaseSync } from "node:sqlite"; import path from "node:path";
    const tick = () => new Promise((r) => setImmediate(r));
    function wrap(name) {
      const db = new DatabaseSync(path.join(globalThis.__fp.dir, name));
      const prep = (sql) => db.prepare(sql);
      return {
        runSync: (sql, p = []) => prep(sql).run(...p),
        getFirstSync: (sql, p = []) => prep(sql).get(...p) ?? null,
        getAllSync: (sql, p = []) => prep(sql).all(...p),
        runAsync: async (sql, p = []) => { await tick(); return prep(sql).run(...p); },
        getFirstAsync: async (sql, p = []) => { await tick(); return prep(sql).get(...p) ?? null; },
        getAllAsync: async (sql, p = []) => { await tick(); return prep(sql).all(...p); },
        execSync: (sql) => db.exec(sql),
        closeSync: () => db.close(),
      };
    }
    const open = new Map();
    export function openDatabaseSync(name) { if (!open.has(name)) open.set(name, wrap(name)); return open.get(name); }
    export async function openDatabaseAsync(name) { await tick(); return openDatabaseSync(name); }`,
};
registerHooks({
  resolve(specifier, context, next) {
    const source = sources[specifier] ?? nativeModuleSource(specifier);
    if (source) return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
    if (specifier.endsWith("/nativeSocket") || specifier === "./nativeSocket")
      return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent("export function createNativeSocket(url, token, extra) { return new globalThis.__fp.WsSocket(url, [], { headers: { ...extra, Authorization: 'Bearer ' + token } }); }")}` };
    const target = specifier.startsWith(".") && context.parentURL ? new URL(specifier, context.parentURL) : null;
    if (target?.protocol === "file:" && !/\.[a-z]+$/i.test(target.pathname) && existsSync(fileURLToPath(target) + ".ts")) return { shortCircuit: true, url: target.href + ".ts" };
    return next(specifier, context);
  },
});
globalThis.__fp.secure = new Map([
  ["kybern.ink.machines", JSON.stringify({ version: 1, records: [record] })],
  ["kybern.ink.active", environment],
  ["kybern.ink.device", "phone-x"],
  [`kybern.ink.token.${environment}`, "tok"],
]);
globalThis.__DEV__ = false;
// `sqliteModule.ts` loads expo-sqlite with Metro's synchronous `require`.
const sqliteMock = await import("expo-sqlite");
globalThis.require = (id) => {
  if (id === "expo-sqlite") return sqliteMock;
  throw new Error(`No ${id} in this harness`);
};
const runtime = await import(path.join(here, "../src/state/runtime.ts"));
const notesState = await import(path.join(here, "../src/state/notes.ts"));
const tasksState = await import(path.join(here, "../src/state/tasks.ts"));
const until = async (check, limit = 8000) => {
  const start = performance.now();
  while (!check()) {
    if (performance.now() - start > limit) return undefined;
    await new Promise((r) => setTimeout(r, 0.5));
  }
  return now();
};
// The hook's first render, as React would run it: read the snapshot, then subscribe (the effect).
const render = (id) => {
  let first;
  // The thread's store is the hook's first `useSyncExternalStore`; later ones (its machine's connection) follow.
  let calls = 0;
  globalThis.reconnectSubscribe = (subscribe, get) => {
    const value = get();
    if (calls++ === 0) first = value;
    subscribe(() => {});
    return value;
  };
  runtime.useThread(id);
  globalThis.reconnectSubscribe = undefined;
  return first;
};
const threadOf = (id) => {
  let value;
  let calls = 0;
  globalThis.reconnectSubscribe = (_subscribe, get) => {
    const v = get();
    if (calls++ === 0) value = v;
    return v;
  };
  runtime.useThreadValue(id, (s) => s);
  globalThis.reconnectSubscribe = undefined;
  return value;
};

if (role === "seed") {
  await runtime.boot();
  await until(() => runtime.getState().threads.length > 0);
  for (const id of ["t0", "t10"]) {
    render(id);
    await runtime.ensureThread(id);
  }
  // The hub hands a single machine's lists to its cache after a few seconds.
  await new Promise((r) => setTimeout(r, 6000));
  // The app goes to the background: every cache writes now.
  globalThis.__fp.appState?.forEach((fn) => fn("background"));
  await new Promise((r) => setTimeout(r, 300));
  runtime.connect(null);
  await new Promise((r) => setTimeout(r, 100));
  process.stdout.write(JSON.stringify({ ok: true }) + "\n");
  process.exit(0);
}

// measure
const result = {};
const lists = () => runtime.listsOf(runtime.machineHub().view(), null).threads.length;
t0 = performance.now();
const booting = runtime.boot();
result["home: cached rows"] = await until(() => lists() > 0);
result["notes: cached"] = await until(() => notesState.getNotes().loaded && notesState.getNotes().notes.length > 0);
result["tasks: cached"] = await until(() => tasksState.getTasks().loaded);
await booting;
result["socket open (daemon.info)"] = await until(() => runtime.getState().status === "open");
result["home: fresh rows (threads.list)"] = await until(() => runtime.getState().threads.length > 0);
result["notes: fresh"] = await until(() => served["notes.list"] !== undefined) && (await until(() => true)) && served["notes.list"] + RTT;
// Open a thread saved on the phone, as soon as the app is up: the first render, then its content.
const open = performance.now();
const first = render("t0");
result["thread (saved): first render ms"] = Math.round((performance.now() - open) * 10) / 10;
result["thread (saved): first render has rows"] = first.loaded && first.blocks.length > 0 ? 1 : 0;
result["thread (saved): rows"] = (await until(() => threadOf("t0").loaded)) && Math.round((performance.now() - open) * 10) / 10;
// Fresh: the machine answered the catch-up (a resume from the cursor, or a first page).
await runtime.ensureThread("t0");
result["thread (saved): fresh"] = Math.round((performance.now() - open) * 10) / 10;
result["thread (saved): threads.get"] = served["threads.get t0"] !== undefined ? 1 : 0;
// A thread never opened on this phone.
const open2 = performance.now();
render("t42");
void runtime.ensureThread("t42");
result["thread (new): rows"] = (await until(() => threadOf("t42").loaded)) && Math.round((performance.now() - open2) * 10) / 10;
runtime.connect(null);
process.stdout.write(JSON.stringify(result) + "\n");
process.exit(0);
