// Kybern UI engine measurements: `bun scripts/ui-engine-measure.ts` (prints a report; nothing is written).
//
// 1. First commit: time from the update that closes a fixture's first element to the commit that shows it, with a
//    warm realm (the block already streaming) and a cold one (a new block), through the Worker sandbox.
// 2. Per render: a reader event (slider move, button) from dispatch to commit; the part spent in QuickJS versus the
//    session's own work on the UI thread (compile, checks, structural sharing), using the in-thread sandbox.
// 3. Streaming: the UI thread's cost of one `update()` on the largest fixture (split + build + cached compile).
// 4. Memory: QuickJS heap per live block and process growth for 20 live blocks.
// 5. Bundle: the engine's JavaScript once bundled and minified, plus the WebAssembly file.

import path from "node:path";
import type { UiBlockSession, UiBlockState, UiNode } from "../../../packages/kybern-client/src/ui/contract.ts";
import { UI_FIXTURES } from "../../../packages/kybern-client/src/ui/fixtures/index.ts";
import { programParts } from "../../../packages/kybern-client/src/ui/program.ts";
import { createUiBlockSession, type UiSandbox } from "../../../packages/kybern-client/src/ui/session.ts";
import { splitUiSource } from "../../../packages/kybern-client/src/ui/stream.ts";
import { createGpuixUiSession } from "../src/ui/engine/index.ts";
import { sucraseCompiler } from "../src/ui/engine/jsx.ts";
import { createInlineSandbox, createWorkerSandbox } from "../src/ui/engine/sandbox.ts";

const host = { act() {}, environment: () => ({ dark: false, reducedMotion: false, width: 640 }) };
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * 0.95))]!;
const ms = (x: number) => `${x.toFixed(2)} ms`;

function nextCommit(s: UiBlockSession, pred: (st: UiBlockState) => boolean): Promise<UiBlockState> {
  return new Promise((resolve) => {
    const off = s.subscribe((st) => {
      if (pred(st)) {
        off();
        resolve(st);
      }
    });
  });
}

async function idle(s: UiBlockSession): Promise<void> {
  // Wait until a commit lands and nothing more follows within a few ticks.
  let last = s.state().revision;
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 2));
    if (s.state().revision === last && i > 5) return;
    last = s.state().revision;
  }
}

/** The shortest prefix in which the first top-level element is closed. */
function firstClose(source: string): number {
  for (let i = 1; i <= source.length; i++) {
    const split = splitUiSource(source.slice(0, i), false);
    const first = split.pieces.find((p) => p.kind === "markup" && p.node.kind === "element");
    if (first && first.kind === "markup" && first.node.kind === "element" && !first.node.open) return i;
  }
  return source.length;
}

const hasElement = (nodes: readonly UiNode[]) => nodes.some((n) => n.kind === "element" && !n.open);

async function firstCommit() {
  const sandbox = createWorkerSandbox();
  // Load QuickJS in the worker once, as the app does at its first block.
  const warmup = createGpuixUiSession(host, { sandbox });
  warmup.update("<Text>warm</Text>", true);
  await nextCommit(warmup, (st) => st.status === "ready");
  warmup.dispose();
  const warm: number[] = [];
  const cold: number[] = [];
  for (const { source } of UI_FIXTURES) {
    const at = firstClose(source);
    for (const mode of ["warm", "cold"] as const) {
      const s = createGpuixUiSession(host, { sandbox });
      if (mode === "warm") {
        s.update(source.slice(0, at - 1), false);
        await idle(s);
      }
      const t0 = performance.now();
      const done = nextCommit(s, (st) => hasElement(st.nodes));
      s.update(source.slice(0, at), false);
      await done;
      (mode === "warm" ? warm : cold).push(performance.now() - t0);
      s.dispose();
    }
  }
  sandbox.dispose();
  return { warm, cold };
}

async function perRender() {
  const inline = createInlineSandbox();
  let inRealm = 0;
  const timed: UiSandbox = {
    createRealm(limits, setup) {
      const realm = inline.createRealm(limits, setup);
      return {
        async run(code) {
          const t0 = performance.now();
          const r = await realm.run(code);
          inRealm += performance.now() - t0;
          return r;
        },
        dispose: () => realm.dispose(),
      };
    },
  };
  const rows: { name: string; total: number; realm: number }[] = [];
  for (const name of ["recipe-scaler", "runs-chart", "test-durations", "setup-stepper"]) {
    const fixture = UI_FIXTURES.find((f) => f.name === name)!;
    const s = createUiBlockSession({ compiler: sucraseCompiler, sandbox: timed, host });
    s.update(fixture.source, true);
    await nextCommit(s, (st) => st.status === "ready");
    const find = (nodes: readonly UiNode[], pred: (n: UiNode) => boolean): UiNode | undefined => {
      for (const n of nodes) {
        if (pred(n)) return n;
        if (n.kind === "element") {
          const hit = find(n.children, pred);
          if (hit) return hit;
        }
      }
    };
    const totals: number[] = [];
    const realms: number[] = [];
    for (let i = 0; i < 60; i++) {
      const target = find(s.state().nodes, (n) => n.kind === "element" && Object.values(n.props).some((v) => v && typeof v === "object" && "$handler" in v)) as Extract<UiNode, { kind: "element" }>;
      const [prop, ref] = Object.entries(target.props).find(([, v]) => v && typeof v === "object" && "$handler" in v)! as [string, { $handler: string }];
      const arg = prop === "onChange" && target.type === "Slider" ? [1 + (i % 11)] : prop === "onChange" && target.type === "Segmented" ? [["unit", "integration", "e2e"][i % 3]!] : prop === "onSelect" ? [i % 6] : [i % 2 === 0];
      inRealm = 0;
      const t0 = performance.now();
      const rev = s.state().revision;
      const done = nextCommit(s, (st) => st.revision > rev);
      s.dispatch(ref.$handler, arg as never);
      await Promise.race([done, new Promise((r) => setTimeout(r, 50))]);
      totals.push(performance.now() - t0);
      realms.push(inRealm);
    }
    rows.push({ name, total: median(totals), realm: median(realms) });
    s.dispose();
  }
  inline.dispose();
  return rows;
}

function streaming() {
  const largest = [...UI_FIXTURES].sort((a, b) => b.source.length - a.source.length)[0]!;
  const times: number[] = [];
  const s = createUiBlockSession({ compiler: sucraseCompiler, sandbox: { createRealm: () => ({ run: async () => ({ ok: true, value: '{"nodes":[]}' }), dispose() {} }) }, host });
  for (let i = 1; i <= largest.source.length; i++) {
    const t0 = performance.now();
    s.update(largest.source.slice(0, i), false);
    times.push(performance.now() - t0);
  }
  const splitTimes: number[] = [];
  for (let k = 0; k < 200; k++) {
    const t0 = performance.now();
    programParts(splitUiSource(largest.source, true));
    splitTimes.push(performance.now() - t0);
  }
  return { name: largest.name, chars: largest.source.length, median: median(times), p95: p95(times), max: Math.max(...times), split: median(splitTimes) };
}

async function memory() {
  const sandbox = createWorkerSandbox();
  const warm = createGpuixUiSession(host, { sandbox });
  warm.update("<Text>warm</Text>", true);
  await nextCommit(warm, (st) => st.status === "ready");
  Bun.gc(true);
  const before = process.memoryUsage.rss();
  const sessions: UiBlockSession[] = [];
  for (let i = 0; i < 20; i++) {
    const s = createGpuixUiSession(host, { sandbox });
    const done = nextCommit(s, (st) => st.status !== "streaming");
    s.update(UI_FIXTURES[i % UI_FIXTURES.length]!.source, true);
    await done;
    sessions.push(s);
  }
  Bun.gc(true);
  const after = process.memoryUsage.rss();
  const heaps = (await sandbox.stats().memory()).slice(1);
  for (const s of sessions) s.dispose();
  warm.dispose();
  sandbox.dispose();
  return { perRealm: median(heaps), maxRealm: Math.max(...heaps), growth: after - before };
}

async function bundle() {
  const root = path.resolve(import.meta.dir, "..");
  const sizes: Record<string, number> = {};
  for (const [name, entry, external] of [
    ["engine (session + sucrase + QuickJS loader)", "src/ui/engine/index.ts", []],
    ["sandbox worker", "src/ui/engine/sandbox.worker.ts", []],
    ["shared runtime only", "../../packages/kybern-client/src/ui/session.ts", []],
  ] as const) {
    const out = await Bun.build({ entrypoints: [path.join(root, entry)], target: "bun", minify: true, external: [...external] });
    if (!out.success) throw new AggregateError(out.logs);
    sizes[name] = (await Promise.all(out.outputs.filter((o) => o.kind === "entry-point").map((o) => o.arrayBuffer()))).reduce((a, b) => a + b.byteLength, 0);
  }
  sizes["QuickJS WebAssembly"] = Bun.file(path.join(root, "node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.wasm")).size;
  return sizes;
}

const kb = (b: number) => `${(b / 1024).toFixed(0)} KB`;
console.log(`Bun ${Bun.version}, ${process.platform}/${process.arch}`);
const first = await firstCommit();
console.log(`First commit after the first element closes (Worker, ${first.warm.length} fixtures): warm median ${ms(median(first.warm))}, max ${ms(Math.max(...first.warm))}; cold (new block) median ${ms(median(first.cold))}, max ${ms(Math.max(...first.cold))}`);
for (const row of await perRender()) console.log(`Reader event → commit (${row.name}, in-thread): median ${ms(row.total)}, of which QuickJS ${ms(row.realm)}, session ${ms(row.total - row.realm)}`);
const st = streaming();
console.log(`update() on ${st.name} (${st.chars} chars, every prefix): median ${ms(st.median)}, p95 ${ms(st.p95)}, max ${ms(st.max)}; split+build of the whole block ${ms(st.split)}`);
const mem = await memory();
console.log(`Memory: QuickJS heap per live block median ${kb(mem.perRealm)}, max ${kb(mem.maxRealm)}; process growth for 20 live blocks ${kb(mem.growth)}`);
for (const [name, size] of Object.entries(await bundle())) console.log(`Bundle: ${name} ${kb(size)} minified`);
process.exit(0);
