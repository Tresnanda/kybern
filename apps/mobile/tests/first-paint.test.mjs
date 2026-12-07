// Round 9: every screen paints the phone's copies on its first frame, then the machine's answer reconciles them.
// The saved transcript is read before the thread screen's first render, the lists are read beside the event
// subscription, a cold start resumes a saved thread from its cursor, likely threads and a pressed row are caught up
// ahead of the tap within the prefetch bounds, and each machine's agent list is kept on the phone for the next launch.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { nativeModuleSource, seedSecure } from "./native-mocks.mjs";
import { PROTOCOL_VERSION } from "../../../packages/kybern-client/src/types.ts";

seedSecure({
  "kybern.ink.machines": JSON.stringify({ version: 1, records: [{ machineId: "host", name: "Mac", routes: [{ kind: "direct_advertised", url: "http://localhost" }], member: false }] }),
  "kybern.ink.active": "host",
  "kybern.ink.token.host": "fixture",
});
// The documents folder in memory, with last launch's list cache: the agents of this machine and of another one.
const codex = { kind: "codex", display_name: "Codex", available: true, instances: ["default"], models: [{ id: "gpt-5", display_name: "GPT-5" }] };
const pi = { kind: "pi", display_name: "Pi", available: true, instances: ["default"], models: [] };
globalThis.__files = new Map([
  ["kybern-list-cache.json", JSON.stringify({ v: 1, machines: { host: { providers: { savedAt: 1, items: [codex] } }, vps: { providers: { savedAt: 1, items: [pi] } } } })],
]);
const sources = {
  "expo-file-system": `export const Paths = { document: "/doc" };
    export class File {
      constructor(_dir, name) { this.name = name; }
      get exists() { return globalThis.__files.has(this.name); }
      create() { globalThis.__files.set(this.name, ""); }
      write(t) { globalThis.__files.set(this.name, t); }
      writeSync(t) { globalThis.__files.set(this.name, t); }
      textSync() { return globalThis.__files.get(this.name) ?? ""; }
    }`,
};
registerHooks({ resolve(specifier, context, next) {
  const source = sources[specifier] ?? nativeModuleSource(specifier);
  if (source) return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
  const url = specifier.startsWith(".") && context.parentURL ? new URL(specifier, context.parentURL) : null;
  if (url?.protocol === "file:" && !/\.[a-z]+$/i.test(url.pathname) && existsSync(fileURLToPath(url) + ".ts")) return { shortCircuit: true, url: url.href + ".ts" };
  return next(specifier, context);
} });

const disk = await import("../src/state/transcriptDisk.ts");
const { memoryTranscriptCacheStore } = await import("../../../packages/kybern-client/src/transcriptCache.ts");
const runtime = await import("../src/state/runtime.ts");
const { listCache } = await import("../src/state/listCache.ts");

const at = "2026-12-01T00:00:00Z";
const thread = (id, extra = {}) => ({ id, project_id: "project", last_seq: 5, status: "idle", pinned: false, title: id, provider: { kind: "codex" }, created_at: at, updated_at: at, ...extra });
const saved = (id, text) => ({
  thread: thread(id), blocks: [{ kind: "assistant", id: "m1", turnId: "turn", at, seq: 5, text, complete: true }],
  pendingApprovals: [], checkpoints: [], lastSeq: 5, loaded: true, nextBeforeSeq: null, tasks: [], taskActivity: {},
});
const listed = [
  thread("saved"),
  thread("w1", { status: "awaiting-approval", updated_at: "2026-12-01T00:01:00Z" }),
  thread("r1", { status: "running", updated_at: "2026-12-01T00:02:00Z" }),
  ...Array.from({ length: 6 }, (_, i) => thread(`idle${i}`)),
];
const sockets = [];
class Socket {
  readyState = 0; sent = [];
  constructor() { sockets.push(this); }
  open() { this.readyState = 1; this.onopen?.(); }
  close() { this.readyState = 3; }
  frame(value) { this.onmessage?.({ data: JSON.stringify(value) }); }
  reply(request, result) { this.frame({ jsonrpc: "2.0", id: request.id, result }); }
  pending(method) { return this.sent.filter((r) => r.method === method && !r.answered); }
  answer(request, result) { request.answered = true; this.reply(request, result); }
  send(text) {
    const request = JSON.parse(text); this.sent.push(request);
    let result;
    switch (request.method) {
      case "daemon.info": result = { version: "0.28.6", protocol_version: PROTOCOL_VERSION, environment_id: "host", machine_id: "host", features: [] }; break;
      // Answered by the test.
      case "events.subscribe": case "threads.get": case "providers.list": return;
      case "threads.list": result = request.params.since_seq != null ? { threads: [], head_seq: 40, activity: [] } : { threads: listed, head_seq: 40, activity: [] }; break;
      case "projects.list": result = { projects: [{ id: "project", name: "project", path: "/p", is_git: true, brief_in_all_threads: false, created_at: at, updated_at: at }] }; break;
      case "approvals.list": result = { approvals: [] }; break;
      case "queue.list": result = { messages: [] }; break;
      case "settings.get": result = { default_provider: "codex", providers: {} }; break;
      // Pin and archive are answered by the test, so it can look before the answer.
      case "threads.update": case "threads.archive": return;
      default: result = {};
    }
    request.answered = true;
    queueMicrotask(() => this.reply(request, result));
  }
}
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate); };
// A screen's first render of a thread: the hook's first read, before anything async ran.
const firstRender = (id) => {
  let first;
  let calls = 0;
  const offs = [];
  globalThis.reconnectSubscribe = (subscribe, get) => {
    const value = get();
    if (calls++ === 0) first = value;
    offs.push(subscribe(() => {}));
    return value;
  };
  runtime.useThread(id);
  globalThis.reconnectSubscribe = undefined;
  return { first, close: () => offs.forEach((off) => off?.()) };
};
const page = (id, text) => ({ thread: thread(id), transcript: [{ role: "assistant", id: "m1", turn_id: "turn", seq: 5, text, complete: true }], pending_approvals: [], as_of_seq: 40 });

test("first paint from the phone's copies, then the machine reconciles in place within the prefetch bounds", async (t) => {
  const previousSocket = globalThis.WebSocket;
  globalThis.WebSocket = Socket;
  t.after(() => { runtime.connect(null); runtime.resetMachineHub(); globalThis.WebSocket = previousSocket; });
  // "saved" was opened in an earlier session; the store reads one record synchronously, as expo-sqlite does.
  const store = memoryTranscriptCacheStore();
  store.rows.set("host\u0000saved", { machineId: "host", threadId: "saved", schema: disk.TRANSCRIPT_SCHEMA, lastSeq: 5, bytes: 10, usedAt: 1, body: JSON.stringify(disk.savedThread(saved("saved", "Cached answer"))) });
  const syncReads = [];
  store.readSync = (machineId, threadId) => {
    syncReads.push(threadId);
    return store.rows.get(`${machineId}\u0000${threadId}`);
  };
  runtime.setTranscriptStore(store);
  await runtime.boot();
  const host = sockets[0];

  // The composer's agents and models: last launch's list of this machine, never another machine's.
  assert.deepEqual(runtime.getState().providers.map((p) => p.kind), ["codex"]);

  // The thread screen's first render already has the saved rows, offline, before anything async ran.
  const { first } = firstRender("saved");
  assert.equal(first.loaded, true);
  assert.equal(first.blocks[0].text, "Cached answer");
  // A thread with no copy is looked up once per session, not on every render.
  firstRender("idle5").close();
  firstRender("idle5").close();
  assert.equal(syncReads.filter((id) => id === "idle5").length, 1);

  // The socket opens: the lists are asked for at once, beside the event subscription it has not answered yet.
  host.open();
  await settle();
  const subscription = host.pending("events.subscribe")[0];
  assert.ok(subscription, "the event subscription is waiting");
  const firstList = host.sent.find((r) => r.method === "threads.list");
  assert.ok(firstList, "threads.list does not wait for events.ready");
  assert.equal(firstList.params.since_seq, undefined);
  assert.ok(host.sent.some((r) => r.method === "notes.list") && host.sent.some((r) => r.method === "tasks.items.list"), "notes and tasks too");
  await settle();
  const before = runtime.getState().threads;
  assert.equal(before.length, listed.length, "fresh rows before the subscription is ready");

  // Ready: only what changed since then is read, and unchanged rows keep their objects (no remount, no jump).
  host.answer(subscription, { subscription_id: "all", head_seq: 40, replay_ready: true });
  await settle();
  host.frame({ jsonrpc: "2.0", method: "events.ready", params: { subscription_id: "all", head_seq: 40 } });
  await settle();
  const delta = host.sent.filter((r) => r.method === "threads.list").at(-1);
  assert.equal(delta.params.since_seq, 40);
  assert.equal(runtime.getState().threads.find((x) => x.id === "idle0"), before.find((x) => x.id === "idle0"));

  // Likely threads are caught up ahead of a tap: needs-you, then running, then the last opened; two at a time.
  await settle();
  const gets = () => host.pending("threads.get").map((r) => r.params.thread_id);
  assert.deepEqual(gets(), ["w1", "r1"], "the first two in flight, needs-you first");
  for (const request of host.pending("threads.get")) host.answer(request, page(request.params.thread_id, "Fresh"));
  await settle();
  // The saved thread is open on screen: it caught up from its cursor (a daemon of 0.22.0 or later), without a
  // first-page read, even though this is a cold start.
  await settle();
  const resume = host.pending("events.subscribe").find((r) => r.params.thread_id === "saved");
  assert.ok(resume, "the open saved thread resumes from its cursor");
  assert.equal(resume.params.after_seq, 5);
  assert.equal(host.sent.some((r) => r.method === "threads.get" && r.params.thread_id === "saved"), false);

  // A finger on a row: that thread starts loading before the press ends, through the same bounded queue.
  runtime.warmThread("idle3");
  await settle();
  assert.ok(host.pending("threads.get").some((r) => r.params.thread_id === "idle3"));
  assert.ok(host.pending("threads.get").length <= 2, "never more than two first pages at once");

  // The agent list answered: kept for the next launch under this machine only.
  const providers = host.pending("providers.list")[0];
  host.answer(providers, { providers: [codex, pi] });
  await settle();
  assert.deepEqual(listCache().get("host", "providers").map((p) => p.kind), ["codex", "pi"]);
  assert.deepEqual(listCache().get("vps", "providers").map((p) => p.kind), ["pi"], "another machine's list is its own");

  // Pin shows before the machine answers; a failed archive puts the row back.
  const row = (id) => runtime.getState().threads.find((x) => x.id === id);
  const pinning = runtime.mutateThread("threads.update", { thread_id: "idle1", pinned: true }, { pinned: true });
  assert.equal(row("idle1").pinned, true, "pinned at once");
  host.answer(host.pending("threads.update")[0], {});
  await pinning;
  const archiving = runtime.mutateThread("threads.archive", { thread_id: "idle2" }, { status: "archived" }).catch((e) => e);
  assert.equal(row("idle2").status, "archived", "archived at once");
  const archive = host.pending("threads.archive")[0];
  archive.answered = true;
  host.frame({ jsonrpc: "2.0", id: archive.id, error: { code: -32000, message: "Disk full" } });
  assert.ok((await archiving) instanceof Error);
  assert.equal(row("idle2").status, "idle", "put back when the machine refused");
});

test("a note opened before shows its last copy at once; an edit against it still meets a newer copy as a conflict", async () => {
  const { NoteSession, savedNotes, SAVED_NOTES } = await import("../src/state/noteSession.ts");
  const note = (revision, body) => ({ id: "n1", title: "Plan", body, revision, pinned: false, project_id: null, created_at: at, updated_at: at });
  let answer = note(1, "First");
  let release;
  const deps = { scope: "host", subscribeChanges: () => () => {}, call: async (method) => {
    if (method !== "notes.get") throw new Error(method);
    await new Promise((resolve) => (release = resolve));
    return { note: answer };
  } };
  const opened = new NoteSession({ kind: "id", id: "n1" }, deps);
  assert.equal(opened.getSnapshot().loaded, false, "the first open waits for the machine");
  const reading = opened.sync();
  release();
  await reading;
  const again = new NoteSession({ kind: "id", id: "n1" }, deps);
  assert.equal(again.getSnapshot().loaded, true, "reopened: the last copy, on the first frame");
  assert.equal(again.getSnapshot().body, "First");
  // The machine has a newer revision; the person typed against the shown one before it arrived.
  answer = note(2, "Changed elsewhere");
  const refreshing = again.sync();
  again.setBody("Mine");
  release();
  await refreshing;
  assert.equal(again.getSnapshot().conflict, true, "the newer copy is a conflict, never overwritten");
  assert.equal(again.getSnapshot().body, "Mine", "the person's text stays");
  again.detach();
  // Bounded: past SAVED_NOTES, the least recently shown go first.
  savedNotes.clear();
  for (let i = 0; i <= SAVED_NOTES; i++) {
    let done;
    const one = new NoteSession({ kind: "id", id: `x${i}` }, { ...deps, call: async () => ({ note: { ...note(1, "x"), id: `x${i}` } }) });
    done = one.sync();
    await done;
  }
  assert.equal(savedNotes.size, SAVED_NOTES);
  assert.equal(savedNotes.has("host:x0"), false, "the oldest went");
  assert.equal(savedNotes.has(`host:x${SAVED_NOTES}`), true);
});
