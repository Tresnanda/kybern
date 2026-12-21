// Kybern UI on QuickJS: fixtures stream through real sessions, and a block cannot reach the host.

import { describe, expect, test } from "bun:test";
import type { UiBlockSession, UiBlockState, UiHostAction, UiNode } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { UI_FIXTURES } from "../../../../../packages/kybern-client/src/ui/fixtures/index.ts";
import { createGpuixUiSession } from "./index.ts";
import { createInlineSandbox, createWorkerSandbox, type GpuixSandbox } from "./sandbox.ts";

const sandbox = createInlineSandbox();

function host() {
  const actions: UiHostAction[] = [];
  return { actions, act: (a: UiHostAction) => void actions.push(a), environment: () => ({ dark: true, reducedMotion: false, width: 640 }) };
}

/** Resolves when the session has published a state that is not streaming (or after `ms`). */
function settled(s: UiBlockSession, ms = 3000): Promise<UiBlockState> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      off();
      resolve(s.state());
    };
    const timer = setTimeout(done, ms);
    const off = s.subscribe((st) => st.status !== "streaming" && done());
    if (s.state().status !== "streaming") done();
  });
}

/** Lets queued runs finish. */
async function idle(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 0));
}

function errors(nodes: readonly UiNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    if (n.kind === "error") out.push(`${n.id}: ${n.message} ${n.detail ?? ""}`);
    if (n.kind === "element") errors(n.children, out);
  }
  return out;
}

function text(nodes: readonly UiNode[]): string {
  return nodes.map((n) => (n.kind === "text" ? n.text : n.kind === "element" ? text(n.children) : `[${n.message}]`)).join("");
}

async function run(source: string, sb: GpuixSandbox = sandbox, ms = 3000) {
  const h = host();
  const s = createGpuixUiSession(h, { sandbox: sb });
  s.update(source, true);
  const state = await settled(s, ms);
  return { s, h, state };
}

describe("fixtures on QuickJS", () => {
  test("every prefix of every fixture runs without failing or drawing an error", async () => {
    for (const { name, source } of UI_FIXTURES) {
      const s = createGpuixUiSession(host(), { sandbox });
      const seen: string[] = [];
      let failed: unknown = null;
      s.subscribe((st) => {
        if (st.status === "failed") failed = st.error;
        seen.push(...errors(st.nodes));
      });
      for (let i = 1; i <= source.length; i++) {
        s.update(source.slice(0, i), false);
        // Let each version run (the session collapses versions that arrive during a run).
        if (i % 3 === 0) await idle(2);
      }
      s.update(source, true);
      const state = await settled(s);
      expect({ name, failed, seen }).toEqual({ name, failed: null, seen: [] });
      expect(state.status).toBe("ready");
      s.dispose();
    }
  }, 60_000);

  test("numbers and dates format through the Intl stand-in", async () => {
    const { state } = await run(
      `<Text>{(1234567.5).toLocaleString()} {(0.42).toLocaleString("en-US", { style: "percent" })} {new Date(Date.UTC(2026, 11, 22)).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}</Text>`,
    );
    expect(text(state.nodes)).toBe("1,234,567.5 42% Dec 22");
  });
});

describe("isolation", () => {
  test("nothing of the host is reachable from a block", async () => {
    const probes = [
      `typeof process`,
      `typeof require`,
      `typeof Bun`,
      `typeof fetch`,
      `typeof setTimeout`,
      `typeof WebAssembly`,
      `typeof globalThis.std + typeof globalThis.os`,
      `typeof (function () { return this })().process`,
      `typeof ({}).constructor.constructor("return this")().Bun`,
      `typeof Function("return globalThis")().process`,
      `typeof eval("globalThis").require`,
      `typeof (async () => {}).constructor`,
      `Object.getOwnPropertyNames(globalThis).filter(k => !/^(Error|EvalError|RangeError|ReferenceError|SyntaxError|TypeError|URIError|InternalError|AggregateError|Array|Object|Function|Iterator|parseInt|parseFloat|isNaN|isFinite|decodeURI|decodeURIComponent|encodeURI|encodeURIComponent|escape|unescape|Infinity|NaN|undefined|eval|Number|Boolean|String|Math|Reflect|Symbol|globalThis|BigInt|Date|RegExp|JSON|Proxy|Map|Set|WeakMap|WeakSet|ArrayBuffer|SharedArrayBuffer|Uint8ClampedArray|Int8Array|Uint8Array|Int16Array|Uint16Array|Int32Array|Uint32Array|BigInt64Array|BigUint64Array|Float16Array|Float32Array|Float64Array|DataView|Promise|WeakRef|FinalizationRegistry|Intl|console|kybern|useState|useMemo|useInterval|__ui_\\w+)$/.test(k)).join(",") || "none"`,
    ];
    const { state } = await run(probes.map((p) => `<Text>{${p}}</Text>`).join("\n"));
    expect(state.nodes.map((n) => text([n]))).toEqual([
      "undefined",
      "undefined",
      "undefined",
      "undefined",
      "undefined",
      "undefined",
      "undefinedundefined",
      "undefined",
      "undefined",
      "undefined",
      "undefined",
      "function",
      "none",
    ]);
  });

  test("prototype pollution stays inside the block's realm", async () => {
    const { state } = await run(
      `<script>Object.prototype.polluted = "yes"; Array.prototype.push = null; JSON.stringify = () => "{}"</script><Text>{({}).polluted}</Text>`,
    );
    expect(text(state.nodes)).toBe("yes");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(typeof Array.prototype.push).toBe("function");
    // Another block's realm is untouched too.
    const other = await run(`<Text>{String(({}).polluted)}</Text>`);
    expect(text(other.state.nodes)).toBe("undefined");
  });

  test("an infinite loop is interrupted and the block fails without blocking others", async () => {
    const t0 = performance.now();
    const { state } = await run(`<script>for (;;) {}</script><Text>x</Text>`);
    expect(state.status).toBe("failed");
    expect(state.error?.message).toBe("This block took too long and was stopped");
    expect(performance.now() - t0).toBeLessThan(1000);
    const next = await run(`<Text>fine</Text>`);
    expect(text(next.state.nodes)).toBe("fine");
  });

  test("a memory bomb is stopped by the cap; typed arrays, which bypass it, do not exist", async () => {
    const { state } = await run(`<script>const a = []; for (;;) a.push("y".repeat(1e5) + a.length)</script><Text>x</Text>`);
    expect(state.status).toBe("failed");
    // Which limit trips first depends on how fast this machine allocates.
    expect(["This block used too much memory and was stopped", "This block took too long and was stopped"]).toContain(state.error!.message);
    const typed = await run(`<Text>{typeof Float64Array + typeof ArrayBuffer + typeof DataView}</Text>`);
    expect(text(typed.state.nodes)).toBe("undefinedundefinedundefined");
  });

  test("slow native calls that outrun the deadline and the memory cap are cut off by the worker's watchdog", async () => {
    // QuickJS checks its interrupt every ~10,000 bytecodes, and large plain arrays are allocated past its memory
    // cap: this loop runs for seconds and grows the heap by gigabytes on the calling thread. In the Worker, the
    // memory watch (or the deadline watchdog) replaces the worker within a fraction of that.
    const worker = createWorkerSandbox();
    try {
      const warm = await run(`<Text>warm</Text>`, worker);
      expect(warm.state.status).toBe("ready");
      let ticks = 0;
      const timer = setInterval(() => ticks++, 10);
      const t0 = performance.now();
      const before = process.memoryUsage.rss();
      const { state } = await run(`<script>const a = []; for (;;) a.push(new Array(1e5).fill(7))</script><Text>x</Text>`, worker, 8000);
      clearInterval(timer);
      expect(state.status).toBe("failed");
      expect(state.error!.message).toBe("This block used too much memory and was stopped");
      expect(performance.now() - t0).toBeLessThan(3000);
      expect(process.memoryUsage.rss() - before).toBeLessThan(400 * 1024 * 1024);
      expect(ticks).toBeGreaterThan(20);
      // The worker was replaced; new blocks run.
      const after = await run(`<Text>after</Text>`, worker);
      expect(text(after.state.nodes)).toBe("after");
    } finally {
      worker.dispose();
    }
  }, 15_000);

  test("runaway recursion becomes an error node", async () => {
    const { state } = await run(`<Text>{(function f(n) { return f(n + 1) })(0)}</Text><Text>after</Text>`);
    expect(state.status).toBe("ready");
    expect(errors(state.nodes)[0]).toContain("stack overflow");
    expect(text([state.nodes[1]!])).toBe("after");
  });

  test("kybern actions are refused outside a reader event and checked inside one", async () => {
    const { s, h, state } = await run(
      `<script>let refused = false; try { kybern.reply("sneaky") } catch { refused = true }
       const bad = { toString() { kybern.reply("smuggled"); return "x" } }</script>
       <Text>{String(refused)}</Text>
       <Text>{String(bad)}</Text>
       <Button onClick={() => kybern.reply("ok", { value: { big: "x".repeat(20000) } })}>Big value</Button>
       <Button onClick={() => kybern.reply("fine", { label: "Fine" })}>Fine</Button>`,
    );
    expect(text([state.nodes[0]!])).toBe("true");
    expect(errors(state.nodes).length).toBe(1);
    const buttons = state.nodes.filter((n): n is Extract<UiNode, { kind: "element" }> => n.kind === "element" && n.type === "Button");
    for (const b of buttons) {
      s.dispatch((b.props.onClick as { $handler: string }).$handler, []);
      await idle();
    }
    expect(h.actions).toEqual([{ kind: "reply", text: "fine", label: "Fine" }]);
  });

  test("blocks run in a Worker off the calling thread", async () => {
    const worker = createWorkerSandbox();
    try {
      const { state } = await run(`<script>const [n] = useState(41)</script><Stat label="n" value={n + 1} />`, worker);
      expect(state.status).toBe("ready");
      expect((state.nodes[0] as Extract<UiNode, { kind: "element" }>).props.value).toBe(42);
      // A looping block is interrupted inside the worker while this thread keeps running timers.
      let ticks = 0;
      const timer = setInterval(() => ticks++, 5);
      const loop = await run(`<script>for (;;) {}</script>`, worker);
      clearInterval(timer);
      expect(loop.state.status).toBe("failed");
      expect(ticks).toBeGreaterThan(3);
      const mem = await worker.stats().memory();
      expect(mem.length).toBeGreaterThan(0);
    } finally {
      worker.dispose();
    }
  });
});
