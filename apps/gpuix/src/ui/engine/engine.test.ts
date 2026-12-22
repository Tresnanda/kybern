// Kybern UI on QuickJS: fixtures stream through real sessions, and a block cannot reach the host.

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import type { UiBlockSession, UiBlockState, UiHostAction, UiNode } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { UI_FIXTURES } from "../../../../../packages/kybern-client/src/ui/fixtures/index.ts";
import { createGpuixUiSession } from "./index.ts";
import { createInlineSandbox, createWorkerSandbox, type GpuixSandbox } from "./sandbox.ts";
import { sourceHash } from "./wasm/build.ts";
import lock from "./wasm/kui_sandbox.json";
import wasmPath from "./wasm/kui_sandbox.wasm" with { type: "file" };

// Deadlines in the engine count CPU time, so on a busy machine these take longer and still pass.
setDefaultTimeout(60_000);

const sandbox = createInlineSandbox();

function host() {
  const actions: UiHostAction[] = [];
  return { actions, act: (a: UiHostAction) => void actions.push(a), environment: () => ({ dark: true, reducedMotion: false, width: 640 }) };
}

/** Resolves when the session has published a state that is not streaming (or after `ms`). */
function settled(s: UiBlockSession, ms = 30_000): Promise<UiBlockState> {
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

async function run(source: string, sb: GpuixSandbox = sandbox, ms = 30_000) {
  const h = host();
  const s = createGpuixUiSession(h, { sandbox: sb });
  s.update(source, true);
  const state = await settled(s, ms);
  return { s, h, state };
}

describe("fixtures on QuickJS", () => {
  test("every fixture streams through its prefixes without failing or drawing an error", async () => {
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
        if (i % 9 === 0) await idle(1);
      }
      s.update(source, true);
      const state = await settled(s);
      expect({ name, failed, seen }).toEqual({ name, failed: null, seen: [] });
      expect(state.status).toBe("ready");
      s.dispose();
    }
  });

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
      `Object.getOwnPropertyNames(globalThis).filter(k => !/^(Error|EvalError|RangeError|ReferenceError|SyntaxError|TypeError|URIError|InternalError|AggregateError|Array|Object|Function|Iterator|parseInt|parseFloat|isNaN|isFinite|decodeURI|decodeURIComponent|encodeURI|encodeURIComponent|escape|unescape|Infinity|NaN|undefined|eval|Number|Boolean|String|Math|Reflect|Symbol|globalThis|BigInt|Date|RegExp|JSON|Proxy|Map|Set|WeakMap|WeakSet|ArrayBuffer|SharedArrayBuffer|Uint8ClampedArray|Int8Array|Uint8Array|Int16Array|Uint16Array|Int32Array|Uint32Array|BigInt64Array|BigUint64Array|Float16Array|Float32Array|Float64Array|DataView|Promise|WeakRef|FinalizationRegistry|SuppressedError|DisposableStack|AsyncDisposableStack|queueMicrotask|Intl|console|kybern|useState|useMemo|useInterval|__ui_\\w+)$/.test(k)).join(",") || "none"`,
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
    const { state } = await run(`<script>for (;;) {}</script><Text>x</Text>`);
    expect(state.status).toBe("failed");
    expect(state.error?.message).toBe("This block took too long and was stopped");
    const next = await run(`<Text>fine</Text>`);
    expect(text(next.state.nodes)).toBe("fine");
  });

  test("typed arrays do not exist", async () => {
    const typed = await run(`<Text>{typeof Float64Array + typeof ArrayBuffer + typeof DataView}</Text>`);
    expect(text(typed.state.nodes)).toBe("undefinedundefinedundefined");
  });

  test("runaway recursion becomes an error node", async () => {
    const { state } = await run(`<Text>{(function f(n) { return f(n + 1) })(0)}</Text><Text>after</Text>`);
    expect(state.status).toBe("ready");
    expect(errors(state.nodes)[0]).toContain("call stack");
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

  test("a worker that hangs is replaced, and the other blocks carry on with the state they had", async () => {
    const worker = createWorkerSandbox({ workerUrl: new URL("./sandbox.hang.fixture.ts", import.meta.url), watchdogMs: 100 });
    try {
      const counter = await run(`<script>const [n, setN] = useState(0)</script><Button onClick={() => setN(n + 1)}>{n}</Button>`, worker);
      const press = async (to: string) => {
        const button = counter.s.state().nodes[0] as Extract<UiNode, { kind: "element" }>;
        const drawn = new Promise<void>((resolve) => {
          const off = counter.s.subscribe((st) => text(st.nodes) === to && (off(), resolve()));
        });
        counter.s.dispatch((button.props.onClick as { $handler: string }).$handler, []);
        await drawn;
      };
      await press("1");
      await press("2");
      const hung = await run(`<script>"hang the worker"</script><Text>x</Text>`, worker);
      expect(hung.state.status).toBe("failed");
      expect(hung.state.error?.message).toBe("This block took too long and was stopped");
      expect(text(counter.s.state().nodes)).toBe("2");
      await press("3");
      counter.s.dispose();
      hung.s.dispose();
    } finally {
      worker.dispose();
    }
  });
});

describe("limits", () => {
  const limits = { memoryBytes: 32 * 1024 * 1024, runMs: 50, stackBytes: 512 * 1024 };

  test("a realm never holds more than its cap, whatever it allocates", async () => {
    const realms = await sandbox.realms();
    for (const [i, bomb] of ["const a = []; for (;;) a.push(new Array(1e5).fill(7))", "const a = []; for (;;) a.push('y'.repeat(1e5) + a.length)", "const a = []; for (let i = 0; ; i++) a[i] = i"].entries()) {
      const id = 1e6 + i;
      realms.create(id, limits, `"ready"`);
      const result = realms.run(id, bomb, 60_000);
      expect(result).toEqual({ ok: false, error: { kind: "memory", message: "out of memory" } });
      expect(realms.peak(id)).toBeLessThanOrEqual(limits.memoryBytes);
      // Refused, not broken: the realm still runs.
      expect(realms.run(id, "String(1 + 1)")).toEqual({ ok: true, value: "2" });
      realms.dispose(id);
    }
  });

  test("blocks together stay under the thread's total: the largest goes", async () => {
    const small = createInlineSandbox({ totalBytes: 40 * 1024 * 1024 });
    const realms = await small.realms();
    const keep = "globalThis.a = []; for (let i = 0; i < 300; i++) a.push(new Array(1e4).fill(i)); 'ok'";
    for (const id of [1, 2]) expect(realms.create(id, limits, `"ready"`).ok).toBe(true);
    expect(realms.run(1, keep, 60_000).ok).toBe(true);
    const second = realms.run(2, keep, 60_000);
    expect(realms.size).toBe(1);
    expect(second.ok).toBe(realms.has(2));
    small.dispose();
  });

  test("the realm made ahead goes to one block, and only to one that asks for the same", async () => {
    const own = createInlineSandbox();
    const realms = await own.realms();
    realms.prepare(limits, `globalThis.made = "ahead"; "ready"`);
    expect(realms.create(1, { ...limits, runMs: 250 }, `globalThis.made = "ahead"; "ready"`).ok).toBe(true);
    expect(realms.size).toBe(2);
    for (const id of [2, 3]) {
      expect(realms.create(id, limits, `globalThis.made = "ahead"; "ready"`).ok).toBe(true);
      expect(realms.run(id, "const was = made; made += id_(); function id_() { return '!' }; was")).toEqual({ ok: true, value: "ahead" });
    }
    expect(realms.size).toBe(3);
    own.dispose();
  });

  test("a disposed block's instance is collected", async () => {
    let collected = 0;
    const registry = new FinalizationRegistry(() => collected++);
    const realms = await sandbox.realms();
    for (let i = 0; i < 10; i++) {
      realms.create(2e6 + i, limits, `"ready"`);
      registry.register(realms.memoryObject(2e6 + i)!, i);
      realms.dispose(2e6 + i);
    }
    for (let i = 0; i < 50 && collected < 8; i++) {
      Bun.gc(true);
      await idle(1);
    }
    // A conservative collector may still see one or two on the stack.
    expect(collected).toBeGreaterThanOrEqual(8);
  });

  test("the module is the one its sources build, and can reach a clock and nothing else", async () => {
    const bytes = await Bun.file(wasmPath).bytes();
    // Changed the realm core, QuickJS or the module's own files? Run `bun src/ui/engine/wasm/build.ts` and commit both outputs.
    expect(sourceHash()).toBe(lock.sources);
    expect(new Bun.CryptoHasher("sha256").update(bytes).digest("hex")).toBe(lock.wasm);
    const module = new WebAssembly.Module(bytes);
    expect(WebAssembly.Module.imports(module).map((i) => i.name).sort()).toEqual(["date", "now", "zone"]);
    const zero = () => 0;
    const memory = new WebAssembly.Instance(module, { kui: { now: zero, date: zero, zone: zero } }).exports.memory as WebAssembly.Memory;
    const pages = memory.buffer.byteLength / 65536;
    expect(() => memory.grow(48 * 16 - pages + 1)).toThrow();
  });
});
