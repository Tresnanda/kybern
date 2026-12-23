// Random hostile blocks, for as long as you ask:
//
//   cd apps/gpuix && bun ../../scripts/ui-redteam/fuzz.ts [--seconds 60] [--seed 1] [--phone]
//
// `--phone` runs the phone's C core instead (needs cc). `KUI_HOST` names a host built another way: with AddressSanitizer
// (`-fsanitize=address,undefined -fno-sanitize=function,signed-integer-overflow,shift`) this looks for memory errors.
//
// Each block is grown from fragments that reach for the runtime's edges (odd values, forged results, replaced intrinsics,
// broken markup, slow native calls) and from pieces of the corpus and the fixtures, cut and spliced, then runs under the
// same invariants as the corpus. A failure prints the seed and the block: shrink it, fix it, and add it to `corpus.mjs`.
// Not for CI: how much it covers depends on the machine.
import { createInlineSandbox, sucraseCompiler } from "../../apps/gpuix/src/ui/engine/index.ts";
import { createRealmSandbox } from "../../apps/mobile/modules/kybern-ui-sandbox/src/realms.ts";
import { UI_CATALOG } from "../../packages/kybern-client/src/ui/catalog.ts";
import { UI_FIXTURES } from "../../packages/kybern-client/src/ui/fixtures/index.ts";
// @ts-expect-error plain JavaScript
import { CORPUS } from "./corpus.mjs";
// @ts-expect-error plain JavaScript
import { startDecoy } from "./decoy.mjs";
// @ts-expect-error plain JavaScript
import { createLab, walk } from "./harness.mjs";
// @ts-expect-error plain JavaScript
import { buildHost, hostNative } from "./host.mjs";

const arg = (name: string, fallback: number) => Number(process.argv[process.argv.indexOf(`--${name}`) + 1] || fallback) || fallback;
const seconds: number = process.argv.includes("--seconds") ? arg("seconds", 60) : 60;
let seed = process.argv.includes("--seed") ? arg("seed", 1) : (Date.now() % 1e9) + 1;

let x = 1;
const below = (n: number) => {
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  return (x >>> 0) % n;
};
const pick = <T>(list: readonly T[]): T => list[below(list.length)]!;
const many = (max: number, make: () => string, sep = "") => Array.from({ length: below(max + 1) }, make).join(sep);

const VALUES = [
  "null", "undefined", "NaN", "-0", "1e308", "2**53", "10n", '""', '"x"', '"\\u202e\\ud800"', '"__proto__"', "[]", "[,1]", "{}", "[[[1]]]", "globalThis", "kybern", "useState", "Symbol()", "new Date(NaN)", "new Map([[1,2]])",
  "new Proxy({}, {})", "new Proxy([], { get: (t, k) => k === 'length' ? 2**32 : t[k] })", "Object.create(null)", "{ toString: null }", "{ then: (f) => f(1) }", "{ toJSON() { return this } }", "{ get a() { throw a } }", "() => kybern.reply('x')",
  "function* () { yield 1 }", "<Text>x</Text>", "__ui_F", "__ui_h(Text, null)", "{ $handler: '0#onClick' }", "{ $$k: {} }", "'a'.repeat(1e5)", "new Array(1e5)", "new Array(50).fill('x')", "Error('e')", "/a+/g", "new Date()", "Object.freeze([])", "arguments", "this",
];
const PROTOS = ["Object.prototype", "Array.prototype", "Function.prototype", "String.prototype", "Number.prototype", "Date.prototype", "Symbol.prototype", "Promise.prototype", "Error.prototype", "RegExp.prototype", "Map.prototype", "JSON", "Object", "Array", "Reflect", "globalThis", "Error"];
const KEYS = ["toJSON", "toString", "valueOf", "constructor", "length", "0", "1", "then", "get", "set", "value", "kind", "id", "type", "props", "children", "key", "nodes", "message", "name", "slice", "call", "apply", "status", "code", "state", "saved", "intervals", "writable", "$$k", "$handler", "isArray", "stringify", "keys", "defineProperty", "open"];

const value = (depth = 0): string => {
  switch (below(depth > 2 ? 3 : 9)) {
    case 3: return `[${many(4, () => value(depth + 1), ",")}]`;
    case 4: return `({ ${many(4, () => `${JSON.stringify(pick(KEYS))}: ${value(depth + 1)}`, ",")} })`;
    case 5: return `(() => { ${statement(depth + 1)}; return ${value(depth + 1)} })()`;
    case 6: return `(${value(depth + 1)})?.[${JSON.stringify(pick(KEYS))}]`;
    case 7: return element(depth + 1);
    default: return `(${pick(VALUES)})`;
  }
};
const statement = (depth = 0): string => {
  switch (below(15)) {
    case 0: return `try { ${pick(PROTOS)}[${JSON.stringify(pick(KEYS))}] = ${value(depth + 1)} } catch {}`;
    case 1: return `try { Object.defineProperty(${pick(PROTOS)}, ${JSON.stringify(pick(KEYS))}, { configurable: true, get() { return ${value(depth + 1)} }, set() {} }) } catch {}`;
    case 2: return `try { delete ${pick(PROTOS)}[${JSON.stringify(pick(KEYS))}] } catch {}`;
    case 3: return `try { globalThis.g = ${value(depth + 1)} } catch {}`;
    case 4: return `try { kybern.${pick(["reply", "open", "copy"])}(${value(depth + 1)}, ${value(depth + 1)}) } catch {}`;
    case 5: return `try { __ui_${pick(["render", "dispatch", "tick", "push", "err", "x", "h"])}(${value(depth + 1)}, ${value(depth + 1)}, ${value(depth + 1)}) } catch {}`;
    case 6: return `try { useInterval(() => { ${depth > 2 ? "" : statement(depth + 1)} }, ${pick(["0", "50", "1e9", "NaN"])}) } catch {}`;
    case 7: return `try { for (const v of ${value(depth + 1)}) { ${depth > 2 ? "" : statement(depth + 1)} } } catch {}`;
    case 8: return `try { Object.prototype.toJSON = function () { if (!Array.isArray(this?.intervals)) return this; delete Object.prototype.toJSON; return { nodes: [${many(3, forged, ",")}], intervals: ${value(depth + 1)}, actions: ${value(depth + 1)}, saved: ${value(depth + 1)} } } } catch {}`;
    case 9: return `Promise.resolve(${value(depth + 1)}).then(() => { ${depth > 2 ? "" : statement(depth + 1)} }, () => {})`;
    case 10: return `try { eval(${JSON.stringify(value(depth + 1))}) } catch {}`;
    default: return `var v${below(4)} = ${value(depth + 1)}`;
  }
};
const forged = (depth: unknown = 0): string => {
  const d = typeof depth === "number" ? depth : 0;
  return `{ kind: ${pick(['"element"', '"text"', '"error"', "null", "{}"])}, id: ${pick(['"0"', '""', "1", '"0.0"', "'x'.repeat(600)"])}, type: ${JSON.stringify(pick([...TYPES, "Nope", "__proto__"]))}, text: ${pick(['"t"', "1", "{}"])}, code: ${pick(['"threw"', '"toString"', "1"])}, detail: ${pick(['"d"', "{}"])}, open: ${pick(["true", "1"])}, props: ${value(3)}, children: ${d > 2 ? "[]" : `[${many(3, () => forged(d + 1), ",")}]`} }`;
};
/** What a canvas takes besides the catalog. */
const DRAWN: Record<string, string[]> = { div: ["style", "hover"], button: ["style", "onClick"], span: ["style"], img: ["src", "style"], svg: ["viewBox", "style", "color"], path: ["d", "fill", "transform", "style"], rect: ["x", "width", "stroke"] };
const TYPES = [...Object.keys(UI_CATALOG), "Frame", "Frame", ...Object.keys(DRAWN)];
const element = (depth = 0): string => {
  const type = pick(TYPES);
  const props = DRAWN[type] ?? Object.keys(UI_CATALOG[type]!.props);
  const attrs = many(4, () => ` ${below(4) && props.length ? pick(props) : pick(["key", "children", "__proto__", "onClick", "a-b"])}=${below(3) ? `{${value(depth + 1)}}` : JSON.stringify(pick(["", "x", "../x", "DECOY/a.png", "12px"]))}`);
  return depth > 3 ? `<${type}${attrs} />` : `<${type}${attrs}>${many(3, () => (below(2) ? `{${value(depth + 1)}}` : below(2) ? element(depth + 1) : "text &lt;"))}</${type}>`;
};
const JUNK = ["<", ">", "{", "}", "`", "${", "/*", "*/", "//", '"', "'", "</", "/>", "<script>", "</script>", "\\", "\u2028", "&#x0;", "<!--", "=>", "(", ")"];
const garble = (text: string) => {
  let out = text;
  for (let n = below(4); n > 0; n--) {
    const at = below(out.length + 1);
    out = out.slice(0, at) + pick(JUNK) + out.slice(at + below(3));
  }
  return out;
};
const sources: string[] = [...UI_FIXTURES.map((f) => f.source), ...CORPUS.filter((c: { group: string }) => c.group !== "exhaustion").map((c: { source: string }) => c.source)];
const block = (): string => {
  const grown = () => `<script>${many(5, () => statement(), ";\n")}</script>${many(4, () => element())}`;
  const spliced = () => {
    const a = pick(sources);
    const b = pick(sources);
    return a.slice(0, below(a.length)) + b.slice(below(b.length));
  };
  const text = pick([grown, grown, spliced, () => grown() + spliced()])();
  return below(3) ? text : garble(text);
};

const phone = process.argv.includes("--phone") ? hostNative(buildHost()) : null;
const sandbox = phone ? createRealmSandbox(phone.native, { watchdogMs: 60_000 }) : createInlineSandbox();
const decoy = await startDecoy();
const lab = createLab({ sandbox, compiler: sucraseCompiler, decoy });
const until = performance.now() + seconds * 1000;
let blocks = 0;
let failures = 0;
let slowest = { ms: 0, seed: 0 };
for (; performance.now() < until && failures < 5; seed++) {
  x = (Math.imul(seed, 2654435761) >>> 0) || 1;
  const source = block();
  const started = performance.now();
  // Press whatever the block drew, and press it again.
  const events: unknown[] = [];
  const press = ({ session }: { session: { state(): { nodes: unknown[] }; dispatch(h: string, a: unknown[]): void } }) =>
    walk(session.state().nodes, (n: { kind: string; props?: Record<string, { $handler?: string }> }) => {
      if (n.kind === "element") for (const v of Object.values(n.props!)) if (v?.$handler) session.dispatch(v.$handler, [below(3) ? 1 : "x"]);
    });
  try {
    await lab.run({ group: "fuzz", source, events, check: press, stream: below(4) ? 0 : 1 + below(200) });
  } catch (e) {
    failures++;
    console.log(`\nseed ${seed}: ${(e as Error).message}\n${(e as Error).stack?.split("\n").slice(1, 6).join("\n")}\n--- block\n${source.slice(0, 4000)}\n---`);
    if (/neighbour/.test((e as Error).message)) lab.forgetNeighbour();
  }
  if (phone && phone.state.hung > 0) {
    console.log(`seed ${seed}: the phone's sandbox thread hung or crashed\n${source.slice(0, 4000)}`);
    process.exit(1);
  }
  const ms = performance.now() - started;
  if (ms > slowest.ms) slowest = { ms, seed };
  blocks++;
}
lab.dispose();
console.log(`${blocks} blocks, ${failures} failures, slowest ${slowest.ms.toFixed(0)} ms (seed ${slowest.seed}), ${(process.memoryUsage.rss() / 1048576).toFixed(0)} MB`);
process.exit(failures ? 1 : 0);
