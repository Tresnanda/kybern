import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { nativeModuleSource } from "./native-mocks.mjs";
// Cold start with three saved machines and their lists in the offline cache. The secure store holds the tokens back
// (on Android every read takes tens of milliseconds): the cached rows must be on screen before those reads finish.
const records = ["mac", "vps", "box"].map((id) => ({ machineId: id, name: id, routes: [{ kind: "direct_advertised", url: `http://${id}.ts.net:4173` }], member: true }));
globalThis.__secure = new Map([
  ["kybern.ink.machines", JSON.stringify({ version: 1, records })],
  ["kybern.ink.active", "mac"],
  ["kybern.ink.device", "phone-x"],
  ...records.map((r) => [`kybern.ink.token.${r.machineId}`, "tok"]),
]);
globalThis.__cacheText = JSON.stringify({ v: 1, machines: records.map((r) => ({ machineId: r.machineId, savedAt: Date.now() - 60_000,
  projects: [{ id: `${r.machineId}-p`, name: "kybern", path: "/w/kybern", is_git: true, repo: { root_commit: "r1" }, created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z" }],
  threads: [{ id: `${r.machineId}-t`, project_id: `${r.machineId}-p`, title: "Thread", status: "idle", pinned: false, provider: { kind: "codex" }, updated_at: "2026-12-01T00:00:00Z", last_seq: 1 }] })) });
globalThis.__heldTokens = [];
const sources = {
  "expo-secure-store": `export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = "test";
    export async function setItemAsync(key, value) { globalThis.__secure.set(key, value); }
    export async function getItemAsync(key) {
      if (key.startsWith("kybern.ink.token.")) await new Promise((resolve) => globalThis.__heldTokens.push(resolve));
      return globalThis.__secure.get(key) ?? null;
    }
    export async function deleteItemAsync(key) { globalThis.__secure.delete(key); }`,
  "expo-file-system": `export const Paths = { document: "/doc" };
    export class File { constructor(dir, name) { this.exists = name === "kybern-machine-cache.json"; } create() {} write() {} writeSync() {} textSync() { return this.exists ? globalThis.__cacheText : ""; } }`,
};
registerHooks({ resolve(specifier, context, next) {
  const source = sources[specifier] ?? nativeModuleSource(specifier);
  if (source) return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
  const url = specifier.startsWith(".") && context.parentURL ? new URL(specifier, context.parentURL) : null;
  if (url?.protocol === "file:" && !/\.[a-z]+$/i.test(url.pathname) && existsSync(fileURLToPath(url) + ".ts")) return { shortCircuit: true, url: url.href + ".ts" };
  return next(specifier, context);
} });
globalThis.WebSocket = class { readyState = 0; send() {} close() {} };
const runtime = await import("../src/state/runtime.ts");
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(setImmediate); };

test("a cold start shows every machine's cached rows before the token reads finish, and reads the tokens together", async () => {
  const booting = runtime.boot();
  await settle();
  const lists = runtime.listsOf(runtime.machineHub().view(), null);
  assert.deepEqual(lists.threads.map((t) => t.id).sort(), ["box-t", "mac-t", "vps-t"], "rows from the offline cache, at once");
  assert.ok(globalThis.__heldTokens.length >= 3, "every machine's token is asked for at once, not one after another");
  globalThis.__heldTokens.splice(0).forEach((release) => release());
  await settle();
  // Tokens the set reads for its own connections are released as they come.
  const release = setInterval(() => globalThis.__heldTokens.splice(0).forEach((r) => r()), 1);
  await booting;
  clearInterval(release);
  assert.equal(runtime.getState().activeId, "mac");
  runtime.connect(null);
  runtime.resetMachineHub();
});
