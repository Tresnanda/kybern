// The sandbox the app ships, driven on a desktop: the C realm core (compiled here with the vendored QuickJS-ng) behind
// a stdio host, the mobile wrapper (`src/realms.ts`), the shared session and mobile's JSX compiler. Checks that the
// twelve fixture blocks draw, that reader events reach handlers, and that CPU and memory limits hold, then prints the
// measurements. Needs a C compiler; `pnpm test:sandbox` from apps/mobile (set KUI_HOST to reuse a built host).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

import { createRealmSandbox } from "../src/realms.ts";
import { createUiBlockSession } from "../../../../../packages/kybern-client/src/ui/session.ts";
import { UI_FIXTURES } from "../../../../../packages/kybern-client/src/ui/fixtures/index.ts";
import { sucraseCompiler } from "../../../src/kui/jsx.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

function buildHost() {
  if (process.env.KUI_HOST) return process.env.KUI_HOST;
  const sources = ["test/kui_host.c", "cpp/kui_sandbox.c", "cpp/kui_sandbox.h", "cpp/kui_meter.h", ...["quickjs", "libregexp", "libunicode", "dtoa"].map((f) => `vendor/quickjs-ng/${f}.c`)];
  const hash = createHash("sha256");
  for (const file of sources) hash.update(readFileSync(join(root, file)));
  const dir = join(tmpdir(), "kybern-ui-host");
  const out = join(dir, `kui_host-${hash.digest("hex").slice(0, 12)}`);
  if (existsSync(out)) return out;
  mkdirSync(dir, { recursive: true });
  execFileSync("cc", [
    "-O2", "-std=gnu11", "-funsigned-char", "-DNDEBUG", "-D_GNU_SOURCE", "-DQUICKJS_NG_BUILD", "-w", "-include", join(root, "cpp/kui_meter.h"),
    `-I${join(root, "vendor/quickjs-ng")}`, "-o", out,
    join(root, "test/kui_host.c"), join(root, "cpp/kui_sandbox.c"),
    ...["quickjs", "libregexp", "libunicode", "dtoa"].map((f) => join(root, `vendor/quickjs-ng/${f}.c`)),
    "-lm",
  ], { stdio: "inherit" });
  return out;
}

/** `UiRealmNative` over the stdio host: one request at a time, answered in order (like the app's one native thread). */
function hostNative(path) {
  const child = spawn(path, [], { stdio: ["pipe", "pipe", "inherit"] });
  let buffer = Buffer.alloc(0);
  const waiting = [];
  child.stdout.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const nl = buffer.indexOf(10);
      if (nl < 0) return;
      const [status, len] = buffer.subarray(0, nl).toString().split(" ").map(Number);
      if (buffer.length < nl + 1 + len) return;
      const text = buffer.subarray(nl + 1, nl + 1 + len).toString("utf8");
      buffer = buffer.subarray(nl + 1 + len);
      waiting.shift()([status, text]);
    }
  });
  const send = (header, body = "") =>
    new Promise((resolve) => {
      waiting.push(resolve);
      const bytes = Buffer.from(body, "utf8");
      child.stdin.write(`${header} ${bytes.length}\n`);
      child.stdin.write(bytes);
    });
  return {
    native: {
      create: (id, memory, stack, setup, budget) => send(`create ${id} ${memory} ${stack} ${budget}`, setup),
      run: (id, code, budget) => send(`run ${id} ${budget}`, code),
      dispose: (id) => void send(`dispose ${id}`),
      memory: async (id) => (await send(`memory ${id}`))[1].split(" ").map(Number),
    },
    close: () => child.kill(),
  };
}

const host = hostNative(buildHost());
after(() => host.close());
const sandbox = createRealmSandbox(host.native);

function session(actions = []) {
  return createUiBlockSession({
    compiler: sucraseCompiler,
    sandbox,
    host: { act: (a) => actions.push(a), environment: () => ({ dark: false, reducedMotion: false, width: 360 }) },
  });
}

function settled(s, ms = 5000) {
  return new Promise((resolve, reject) => {
    const check = (state) => {
      if (state.status === "ready" || state.status === "failed") {
        clearTimeout(timer);
        stop();
        resolve(state);
      }
    };
    const timer = setTimeout(() => reject(new Error(`block did not settle: ${JSON.stringify(s.state())}`)), ms);
    const stop = s.subscribe(check);
    check(s.state());
  });
}

const errorsIn = (nodes) => nodes.flatMap((n) => (n.kind === "error" ? [n] : n.kind === "element" ? errorsIn(n.children) : []));
const find = (nodes, type) => nodes.flatMap((n) => (n.kind === "element" ? (n.type === type ? [n, ...find(n.children, type)] : find(n.children, type)) : []));

const measured = [];

test("every fixture draws with no error node", async () => {
  for (const fixture of UI_FIXTURES) {
    const s = session();
    const started = performance.now();
    s.update(fixture.source, true);
    const state = await settled(s);
    const ms = performance.now() - started;
    assert.equal(state.status, "ready", `${fixture.name}: ${JSON.stringify(state.error)}`);
    assert.deepEqual(errorsIn(state.nodes), [], fixture.name);
    assert.ok(state.nodes.length > 0, fixture.name);
    measured.push({ name: fixture.name, firstCommitMs: +ms.toFixed(1) });
    s.dispose();
  }
});

test("a reader event reaches its handler and redraws", async () => {
  const s = session();
  s.update(UI_FIXTURES.find((f) => f.name === "runs-chart").source, true);
  let state = await settled(s);
  const chart = find(state.nodes, "Chart")[0];
  const before = find(state.nodes, "Stat")[0].props.value;
  const runs = [];
  for (let i = 0; i < 20; i++) {
    const t = performance.now();
    s.dispatch(chart.props.onSelect.$handler, [i % 6]);
    await new Promise((resolve) => {
      const stop = s.subscribe(() => (stop(), resolve()));
    });
    runs.push(performance.now() - t);
  }
  s.dispatch(chart.props.onSelect.$handler, [0]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  state = s.state();
  assert.notEqual(find(state.nodes, "Stat")[0].props.value, before);
  assert.equal(find(state.nodes, "Chart")[0].props.selected, 0);
  runs.sort((a, b) => a - b);
  measured.push({ name: "runs-chart event (median of 20)", eventMs: +runs[10].toFixed(2) });
  const memory = await sandbox.memory();
  measured.push({ name: "realm memory (runs-chart)", usedKiB: Math.round(memory.at(-1).used / 1024), peakKiB: Math.round(memory.at(-1).peak / 1024) });
  s.dispose();
});

test("a Choice without a handler replies through the host", async () => {
  const actions = [];
  const s = session(actions);
  s.update(`<Choice options={["Portland", "Austin"]} />`, true);
  const state = await settled(s);
  const choice = find(state.nodes, "Choice")[0];
  s.dispatch(choice.props.onChoose.$handler, ["Austin"]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(actions, [{ kind: "reply", text: "Austin", label: "Austin", value: "Austin" }]);
  s.dispose();
});

test("the realm has nothing of the host", async () => {
  const s = session();
  s.update(
    `<Text>{[typeof Uint8Array, typeof ArrayBuffer, typeof require, typeof fetch, typeof setTimeout, typeof performance, typeof std, typeof os, typeof globalThis.print].join(",")}</Text>`,
    true,
  );
  const state = await settled(s);
  const text = find(state.nodes, "Text")[0].children[0].text;
  assert.equal(text, Array(9).fill("undefined").join(","));
  s.dispose();
});

test("an endless loop is stopped at its deadline", async () => {
  const s = session();
  const started = performance.now();
  s.update(`<script>while (true) {}</script><Text>never</Text>`, true);
  const state = await settled(s);
  assert.equal(state.status, "failed");
  assert.match(state.error.message, /too long/);
  assert.ok(performance.now() - started < 1000);
  s.dispose();
});

test("catastrophic regular expression backtracking is stopped", async () => {
  const s = session();
  const started = performance.now();
  s.update(`<script>const hit = /(a+)+$/.test("a".repeat(40) + "b")</script><Text>{String(hit)}</Text>`, true);
  const state = await settled(s);
  assert.equal(state.status, "failed");
  assert.ok(performance.now() - started < 1000);
  s.dispose();
});

for (const [name, bomb] of [
  ["arrays of arrays", "const a = []; while (true) a.push(new Array(1e5).fill(7))"],
  ["one huge string", `let s = "x"; while (true) s = s + s`],
  ["a sparse array grown densely", "const a = []; for (let i = 0; ; i++) a[i] = i"],
]) {
  test(`memory is capped: ${name}`, async () => {
    const s = session();
    s.update(`<script>${bomb}</script><Text>never</Text>`, true);
    const state = await settled(s);
    assert.equal(state.status, "failed");
    s.dispose();
  });
}

test("the cap is hard: a realm never holds more than its limit", async () => {
  const limit = 8 * 1024 * 1024;
  const realm = sandbox.createRealm({ memoryBytes: limit, runMs: 2000, stackBytes: 512 * 1024 }, `"ready"`);
  const result = await realm.run(`const a = []; while (true) a.push(new Array(1e5).fill(7)); "x"`);
  assert.equal(result.ok, false);
  assert.equal(result.error.kind, "memory");
  const [{ peak }] = (await sandbox.memory()).slice(-1);
  assert.ok(peak <= limit, `peak ${peak} over ${limit}`);
  // The realm is still usable after a refused allocation.
  const next = await realm.run(`String(1 + 1)`);
  assert.deepEqual(next, { ok: true, value: "2" });
  measured.push({ name: "memory bomb under an 8 MiB cap", peakKiB: Math.round(peak / 1024) });
  realm.dispose();
});

test("measurements", () => {
  console.log(JSON.stringify(measured, null, 1));
});
