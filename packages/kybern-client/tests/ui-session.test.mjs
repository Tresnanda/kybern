import assert from "node:assert/strict";
import test from "node:test";
import { createUiBlockSession } from "../src/ui/session.ts";
import { UI_FIXTURES } from "../src/ui/fixtures/index.ts";
import { uiPlainText } from "../src/ui/text.ts";
import { FRAME_PARTS } from "../src/ui/frameParts.ts";
import { catalogSignatures, coerceProps, UI_CATALOG, uiLevelText } from "../src/ui/catalog.ts";
import { fakeHost, fakeTimers, plainCompiler, settle, sucraseCompiler, vmSandbox } from "./ui-fakes.mjs";

const needsCompiler = { skip: sucraseCompiler ? false : "apps/gpuix has no install (sucrase)" };

function session(options = {}) {
  const host = options.host ?? fakeHost();
  const sandbox = options.sandbox ?? vmSandbox();
  const s = createUiBlockSession({ compiler: options.compiler ?? plainCompiler, sandbox, host, timers: options.timers, limits: options.limits });
  return { s, host, sandbox };
}

function walk(nodes, fn) {
  for (const n of nodes) {
    fn(n);
    if (n.kind === "element") walk(n.children, fn);
  }
}
function errors(nodes) {
  const out = [];
  walk(nodes, (n) => n.kind === "error" && out.push(`${n.id}: ${n.message} ${n.detail ?? ""}`));
  return out;
}
function find(nodes, pred) {
  let hit;
  walk(nodes, (n) => {
    if (!hit && pred(n)) hit = n;
  });
  return hit;
}
const byType = (nodes, type) => find(nodes, (n) => n.kind === "element" && n.type === type);

test("every fixture streams prefix by prefix and finishes ready, with no error node at any commit", needsCompiler, async () => {
  for (const { name, source } of UI_FIXTURES) {
    const { s } = session({ compiler: sucraseCompiler });
    const seen = [];
    s.subscribe((state) => {
      assert.notEqual(state.status, "failed", `${name}: ${JSON.stringify(state.error)}`);
      seen.push(...errors(state.nodes));
    });
    for (let i = 1; i <= source.length; i += 1) {
      s.update(source.slice(0, i), false);
      if (i % 7 === 0) await settle(s, 3);
    }
    s.update(source, true);
    const state = await settle(s);
    assert.equal(state.status, "ready", name);
    assert.ok(state.nodes.length > 0, name);
    assert.deepEqual(seen, [], name);
    s.dispose();
  }
});

test("state survives new streaming versions: a slider moved mid-stream keeps its value", async () => {
  const { s } = session();
  const head = `<script>const [n, setN] = useState(4)</script><Slider min={1} max={12} value={n} onChange={setN} />`;
  s.update(head, false);
  let state = await settle(s);
  const slider = byType(state.nodes, "Slider");
  assert.equal(slider.props.value, 4);
  s.dispatch(slider.props.onChange.$handler, [9]);
  state = await settle(s);
  assert.equal(byType(state.nodes, "Slider").props.value, 9);
  s.update(`${head}<Text>Serves {n}</Text><Stat label="x" value={n * 2}`, false);
  s.update(`${head}<Text>Serves {n}</Text><Stat label="x" value={n * 2} />`, true);
  state = await settle(s);
  assert.equal(byType(state.nodes, "Slider").props.value, 9);
  assert.equal(byType(state.nodes, "Stat").props.value, 18);
  assert.equal(uiPlainText(state.nodes).includes("Serves 9"), true);
});

test("ids are stable and unchanged subtrees keep their identity across commits", async () => {
  const { s } = session();
  const src = `<script>const [n, setN] = useState(0)</script><Card title="a"><Text>fixed</Text></Card><Stat label="n" value={n} /><Button onClick={() => setN(n + 1)}>+</Button>`;
  s.update(src, true);
  const first = await settle(s);
  const card = first.nodes[0];
  assert.deepEqual(first.nodes.map((n) => n.id), ["0", "1", "2"]);
  s.dispatch(first.nodes[2].props.onClick.$handler, []);
  const second = await settle(s);
  assert.equal(second.nodes[0], card, "unchanged card keeps identity");
  assert.notEqual(second.nodes[1], first.nodes[1]);
  assert.equal(second.nodes[1].props.value, 1);
  assert.ok(second.revision > first.revision);
  // Streaming more after an element keeps the earlier element's object.
  const { s: t } = session();
  t.update(`<Card title="a"><Text>x</Text></Card>`, false);
  const a = (await settle(t)).nodes[0];
  t.update(`<Card title="a"><Text>x</Text></Card><Badge>new</Badge>`, false);
  // A block that was slow to compile (a busy machine) rests before its next version.
  let b = await settle(t);
  while (b.nodes.length < 2) {
    await new Promise((r) => setTimeout(r, 5));
    b = t.state();
  }
  assert.equal(b.nodes[0], a);
  assert.equal(b.nodes.length, 2);
});

test("keyed children take their key as id; open elements are marked while streaming", async () => {
  const { s } = session();
  s.update(`<List>{["a", "b"].map(k => __ui_h(Item, { key: k }, k))}</List><Stack><Text>par`, false);
  const state = await settle(s);
  const list = state.nodes[0];
  assert.deepEqual(list.children.map((c) => c.id), ["0.0.@a", "0.0.@b"]);
  assert.equal(state.nodes[1].open, true);
  assert.equal(state.nodes[1].children[0].open, true);
  assert.equal(state.status, "streaming");
});

test("a throwing expression becomes an error node in its place and the rest draws", async () => {
  const { s } = session();
  s.update(`<Text>before</Text><Text>{missing.value}</Text><Stat label={nope()} /><Text>after</Text>`, true);
  const state = await settle(s);
  assert.equal(state.status, "ready");
  assert.equal(state.nodes[0].children[0].text, "before");
  assert.equal(state.nodes[1].children[0].kind, "error");
  assert.equal(state.nodes[1].children[0].message, "This part could not be drawn");
  assert.match(state.nodes[1].children[0].detail, /missing/);
  assert.equal(state.nodes[2].kind, "error");
  assert.equal(state.nodes[3].children[0].text, "after");
});

test("unknown elements show their children; wrong prop types fall back; unknown props are dropped", async () => {
  const { s } = session();
  s.update(`<Stak gap="lg"><Text size={42} tone="loud" bogus="x">hi</Text></Stak><Chart height="240" kind="bars" />`, true);
  const state = await settle(s);
  const text = state.nodes[0];
  assert.equal(text.type, "Text");
  assert.equal(text.props.size, "md");
  assert.equal(text.props.tone, "neutral");
  assert.equal("bogus" in text.props, false);
  assert.equal(state.nodes[1].props.height, 240);
  assert.equal(state.nodes[1].props.kind, "line");
});

test("a complete block whose script cannot compile fails; a broken element only shows an error node", async () => {
  const { s } = session();
  s.update(`<script>const = 1</script><Text>x</Text>`, true);
  const state = await settle(s);
  assert.equal(state.status, "failed");
  assert.equal(state.error.message, "This block could not be read");
  assert.ok(state.error.detail);

  const { s: t } = session();
  t.update(`<Text>ok</Text><Text>{(1 +}</Text>`, true);
  const other = await settle(t);
  assert.equal(other.status, "ready");
  assert.equal(other.nodes[0].children[0].text, "ok");
  assert.equal(other.nodes[1].kind, "error");
});

test("host actions come only from a reader event, as checked plain data", async () => {
  const { s, host } = session();
  s.update(
    `<script>
      const [sent, setSent] = useState(false)
      let early = "none"
      try { kybern.reply("from render") } catch (e) { early = "refused" }
    </script>
    <Text>{early}</Text>
    <Button onClick={() => { setSent(true); kybern.reply("Use Portland", { label: "Chose Portland", value: { city: "Portland" } }) }}>Go</Button>
    <Button onClick={() => kybern.reply("x".repeat(5000))}>Big</Button>
    <Button onClick={() => kybern.open({ kind: "url", url: "javascript:alert(1)" })}>Bad</Button>
    <Button onClick={() => kybern.open("src/main.ts:42")}>Open</Button>
    <Button onClick={() => { for (let i = 0; i < 10; i++) kybern.copy("c" + i) }}>Many</Button>`,
    true,
  );
  let state = await settle(s);
  assert.equal(state.nodes[0].children[0].text, "refused");
  assert.deepEqual(host.actions, []);
  const buttons = state.nodes.filter((n) => n.type === "Button");
  for (const b of buttons) {
    s.dispatch(b.props.onClick.$handler, []);
    await settle(s);
  }
  assert.deepEqual(host.actions.slice(0, 2), [
    { kind: "reply", text: "Use Portland", label: "Chose Portland", value: { city: "Portland" } },
    { kind: "open", target: { kind: "file", path: "src/main.ts", line: 42 } },
  ]);
  // One action of a kind from one event; the oversized reply and the javascript: URL never reach the host.
  assert.deepEqual(host.actions.slice(2), [{ kind: "copy", text: "c0" }]);
  state = s.state();
  assert.ok(errors(state.nodes).some((e) => e.includes("That action did not work")), "the second copy throws in the handler");
});

test("a Choice without a handler replies with the option the reader picked", async () => {
  const { s, host } = session();
  s.update(`<Choice options={[{ label: "Portland", value: "pdx" }, "Seattle"]} />`, true);
  const state = await settle(s);
  const choice = state.nodes[0];
  assert.deepEqual(choice.props.options, [
    { label: "Portland", value: "pdx" },
    { label: "Seattle", value: "Seattle" },
  ]);
  s.dispatch(choice.props.onChoose.$handler, ["pdx"]);
  await settle(s);
  assert.deepEqual(host.actions, [{ kind: "reply", text: "Portland", label: "Portland", value: "pdx" }]);
});

test("a table's rows may hold elements and `code`; plain rows stay data", needsCompiler, async () => {
  const draw = async (source) => {
    const { s } = session({ compiler: sucraseCompiler });
    s.update(source, true);
    const { nodes, status } = await settle(s);
    assert.equal(status, "ready");
    assert.deepEqual(errors(nodes), []);
    s.dispose();
    return byType(nodes, "Table");
  };
  const cells = (table) => table.children.map((row) => row.children.map((cell) => cell.children.map((c) => (c.kind === "text" ? c.text : `<${c.type}>${uiPlainText(c.children)}`)).join("")));

  const badge = await draw(`<Table columns={["Step", { label: "Files", align: "end" }, "Risk"]} rows={[["Zod", 1200, <Badge tone="success">Low</Badge>], ["Vite", null, "\`vite.config\` moves"], ["Odd \` mark", true, ""]]} />`);
  assert.equal(badge.children[0].props.header, true);
  assert.deepEqual(cells(badge), [["Step", "Files", "Risk"], ["Zod", "1,200", "<Badge>Low"], ["Vite", "", "<Code>vite.config moves"], ["Odd ` mark", "Yes", ""]]);
  assert.equal(badge.children[1].children[2].children[0].props.tone, "success");
  assert.equal(badge.children[1].children[1].props.align, "end");
  assert.equal(badge.props.rows, undefined);

  const named = await draw(`<Table columns={[{ key: "risk", label: "Risk" }, "name"]} rows={[{ name: "Zod", risk: <Badge>Low</Badge> }]} />`);
  assert.deepEqual(cells(named), [["Risk", "name"], ["<Badge>Low", "Zod"]]);

  const plain = await draw(`<Table columns={["a"]} rows={[["x"], ["y"]]} />`);
  assert.deepEqual([plain.children.length, plain.props.rows], [0, [["x"], ["y"]]]);

  const rows = await draw(`<Table columns={["", { label: "Jest", align: "end" }]}>{["a", "b"].map((n) => <Row><Cell>{n}</Cell><Cell>1</Cell></Row>)}</Table>`);
  assert.deepEqual([rows.children[0].props.header, cells(rows)], [true, [["", "Jest"], ["a", "1"], ["b", "1"]]]);
  const own = await draw(`<Table columns={["x"]}><Row header><Cell>Mine</Cell></Row><Row><Cell>1</Cell></Row></Table>`);
  assert.deepEqual(cells(own), [["Mine"], ["1"]]);

  // Too many cells to draw one by one: the words are kept.
  const long = await draw(`<Table columns={["a", "b"]} rows={Array.from({ length: 600 }, (_, i) => [i, <Badge>Low</Badge>])} />`);
  assert.deepEqual([long.children.length, long.props.rows[599]], [0, [599, "Low"]]);
});

test("a slider's `format` written as a function says what it makes of the value, and never fails the block", needsCompiler, async () => {
  const formats = [
    "() => `${pages / 4} GB`",
    "(v) => v * 2",
    "() => { throw new Error('no') }",
    "() => ({})",
    "() => 'x'.repeat(5000)",
    "() => { setPages(9); return 'sets' }",
    "'{value} GB'",
  ];
  const { s } = session({ compiler: sucraseCompiler });
  s.update(`<script>const [pages, setPages] = useState(12)</script>${formats.map((f) => `<Slider value={pages} onChange={setPages} format={${f}} />`).join("")}<Slider defaultValue={3} format={() => "stays"} />`, true);
  const shown = () => s.state().nodes.filter((n) => n.type === "Slider").map((n) => n.props.format);
  await settle(s);
  assert.deepEqual(errors(s.state().nodes), []);
  assert.deepEqual(shown(), ["3 GB", "24", undefined, undefined, "x".repeat(80), "sets", "{value} GB", undefined]);
  s.dispatch(s.state().nodes[0].props.onChange.$handler, [20]);
  await settle(s);
  assert.deepEqual(shown().slice(0, 2), ["5 GB", "40"]);
  s.dispose();
});

test("a level out of 100 is a percentage, any other names its end, and a label that says it is not repeated", () => {
  assert.equal(uiLevelText(34, 100), "34%");
  assert.equal(uiLevelText(2, 4, { label: "Looks used" }), "2 of 4");
  assert.equal(uiLevelText(1200, 5000), "1,200 of 5,000");
  assert.equal(uiLevelText(21, 30, { min: 15 }), "21");
  assert.equal(uiLevelText(3, 6, { label: "3 of 6 done" }), undefined);
  assert.equal(uiLevelText(42, 100, { label: "42% done" }), undefined);
  assert.equal(uiLevelText(95, 100, { label: "p95 budget" }), "95%");
});

test("`code` written in a sentence is code; in code, a label or an odd mark it stays as written", needsCompiler, async () => {
  const { s } = session({ compiler: sucraseCompiler });
  s.update("<Text>Merge to `main` daily</Text><Code>`raw`</Code><Text>5` tall</Text><Table><Row><Cell>From `dev`</Cell></Row></Table>", true);
  const { nodes } = await settle(s);
  assert.deepEqual(nodes[0].children.map((c) => (c.kind === "text" ? c.text : [c.type, uiPlainText(c.children)])), ["Merge to ", ["Code", "main"], " daily"]);
  assert.equal(new Set(nodes[0].children.map((c) => c.id)).size, 3);
  assert.deepEqual(nodes[1].children.map((c) => c.text), ["`raw`"]);
  assert.deepEqual(nodes[2].children.map((c) => c.text), ["5` tall"]);
  assert.equal(byType(nodes, "Table").children[0].children[0].children[1].type, "Code");
  // While the next piece is still being written, the first stays code.
  const { s: t } = session({ compiler: sucraseCompiler });
  t.update("<Text>Merge `a` to `b", false);
  const [text] = (await settle(t)).nodes;
  assert.deepEqual(text.children.map((c) => (c.kind === "text" ? c.text : c.type)), ["Merge ", "Code", " to `b"]);
});

test("nothing a block returns can pollute the host's prototypes", async () => {
  const { s, host } = session();
  s.update(
    `<script>const evil = JSON.parse('{"__proto__": {"polluted": 1}, "constructor": {"prototype": {"polluted": 1}}, "ok": 2}')</script>
    <Chart data={[evil]} x="ok" y="ok" />
    <Button onClick={() => kybern.reply("r", { value: evil })}>Go</Button>`,
    true,
  );
  const state = await settle(s);
  s.dispatch(state.nodes[1].props.onClick.$handler, []);
  await settle(s);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(state.nodes[0].props.data[0], "__proto__"), false);
  assert.deepEqual(state.nodes[0].props.data, [{ ok: 2 }]);
  assert.deepEqual(host.actions[0].value, { ok: 2 });
});

test("limits: source size, node count, depth, oversized props", async () => {
  const big = session();
  big.s.update(`<Text>${"x".repeat(70 * 1024)}</Text>`, true);
  assert.equal((await settle(big.s)).status, "failed");

  const many = session({ limits: { nodes: 50 } });
  many.s.update(`<List>{Array.from({ length: 200 }, (_, i) => __ui_h(Item, null, "item " + i))}</List>`, true);
  const m = await settle(many.s);
  assert.ok(errors(m.nodes).some((e) => e.includes("too many parts")));
  let count = 0;
  walk(m.nodes, () => count++);
  assert.ok(count <= 52, `${count} nodes`);

  const deep = session({ limits: { depth: 5 } });
  deep.s.update(`${"<Stack>".repeat(8)}<Text>deep</Text>${"</Stack>".repeat(8)}`, true);
  assert.ok(errors((await settle(deep.s)).nodes).some((e) => e.includes("nested too deeply")));

  const huge = session();
  huge.s.update(`<Chart data={Array.from({ length: 100000 }, (_, i) => ({ x: "point " + i, y: i }))} /><Text>still here</Text>`, true);
  const h = await settle(huge.s);
  assert.equal(h.nodes[0].kind, "error");
  assert.equal(h.nodes[0].message, "This part has too much data to show");
  assert.equal(h.nodes[1].children[0].text, "still here");
});

test("a block that never finishes a render fails; one that keeps failing stops running", async () => {
  const { s } = session({ sandbox: vmSandbox({ timeoutMs: 20 }) });
  s.update(`<script>while (true) {}</script><Text>x</Text>`, true);
  const state = await settle(s, 200);
  assert.equal(state.status, "failed");
  assert.equal(state.error.message, "This block took too long and was stopped");

  const { s: t, sandbox } = session({ sandbox: vmSandbox({ timeoutMs: 200 }) });
  t.update(`<script>const [n, setN] = useState(0); if (n > 0) { while (true) {} }</script><Button onClick={() => setN(1)}>go</Button>`, true);
  const ok = await settle(t);
  for (let i = 0; i < 5; i++) {
    t.dispatch(ok.nodes[0].props.onClick.$handler, []);
    await settle(t, 100);
  }
  const final = t.state();
  assert.equal(final.status, "failed");
  assert.equal(final.error.message, "This block stopped because it kept failing");
  const runs = sandbox.runs;
  t.dispatch(ok.nodes[0].props.onClick.$handler, []);
  await settle(t);
  assert.equal(sandbox.runs, runs, "a stopped block runs nothing");
});

test("intervals tick through the session's timers, stop when hidden, and run once under Reduce Motion", async () => {
  const timers = fakeTimers();
  const { s } = session({ timers });
  s.update(`<script>const [n, setN] = useState(0); useInterval(() => setN(n + 1), 10)</script><Text>{n}</Text>`, true);
  let state = await settle(s);
  assert.equal(state.animating, true);
  assert.equal(timers.pending.size, 1);
  assert.equal([...timers.pending.values()][0].ms, 50, "clamped to minIntervalMs");
  timers.fireAll();
  state = await settle(s);
  timers.fireAll();
  state = await settle(s);
  assert.equal(state.nodes[0].children[0].text, "2");
  s.setVisible(false);
  assert.equal(timers.pending.size, 0);
  s.setVisible(true);
  assert.equal(timers.pending.size, 1);

  const reduced = fakeTimers();
  const r = session({ timers: reduced, host: fakeHost({ reducedMotion: true }) });
  r.s.update(`<script>const [n, setN] = useState(0); useInterval(() => setN(n + 1), 100)</script><Text>{n}</Text>`, true);
  await settle(r.s);
  reduced.fireAll();
  await settle(r.s);
  assert.equal(reduced.pending.size, 0);
  assert.equal(r.s.state().nodes[0].children[0].text, "1");
});

test("the catalog coerces props and its signatures stay small and complete", () => {
  assert.equal(coerceProps("Nope", {}), null);
  assert.deepEqual(coerceProps("Stat", { label: 3, value: true, delta: "1.5", extra: 1 }), { label: "3", value: "true", delta: 1.5, better: "up" });
  assert.deepEqual(coerceProps("Heading", { level: 9 }), { level: 3 });
  assert.equal(coerceProps("Button", { onClick: "alert()" }).onClick, undefined);
  const sig = catalogSignatures();
  for (const name of Object.keys(UI_CATALOG)) if (!UI_CATALOG[name].unlisted) assert.match(sig, new RegExp(`^${name}\\b`, "m"));
  assert.ok(sig.length < 2700, `${sig.length} chars`);
});

test("the plain-text fallback keeps a fixture's content", needsCompiler, async () => {
  const fixture = UI_FIXTURES.find((f) => f.name === "recipe-scaler");
  const { s } = session({ compiler: sucraseCompiler });
  s.update(fixture.source, true);
  const text = uiPlainText((await settle(s)).nodes);
  assert.match(text, /## Carbonara\nServings: 4/);
  assert.match(text, /Guanciale \| 150 g/);
});

test("a block whose timers do heavy work rests them, and hiding it drops the ticks still waiting", async () => {
  let clock = 0;
  const timers = { ...fakeTimers(), now: () => clock };
  const realms = vmSandbox();
  let gate = null;
  const sandbox = {
    createRealm(limits, setup) {
      const realm = realms.createRealm(limits, setup);
      return {
        async run(code) {
          if (code.includes("__ui_tick")) clock += 40;
          await gate;
          return realm.run(code);
        },
        dispose: () => realm.dispose(),
      };
    },
  };
  const { s } = session({ sandbox, timers });
  s.update(`<script>const [n, setN] = useState(0); useInterval(() => setN((v) => v + 1), 50); useInterval(() => setN((v) => v + 100), 50)</script><Text>{n}</Text>`, true);
  await settle(s);
  const shown = () => s.state().nodes[0].children[0].text;
  timers.fireAll();
  await settle(s);
  assert.equal(shown(), "101");
  // Two ticks of 40 ms each: 400 ms from their start.
  timers.fireAll();
  await settle(s);
  assert.equal(shown(), "101", "still resting");
  assert.deepEqual([...timers.pending.values()].map((t) => t.ms), [320, 320]);
  clock += 320;
  let open;
  gate = new Promise((resolve) => (open = resolve));
  timers.fireAll();
  s.setVisible(false);
  open();
  await settle(s);
  assert.equal(shown(), "102", "the tick that was running finishes; the one behind it is dropped");
  assert.equal(timers.pending.size, 0);
});

test("a block that is slow to compile is not compiled again for every token, and its last version always is", async () => {
  let clock = 0;
  let compiled = 0;
  const timers = { ...fakeTimers(), now: () => clock };
  const slow = {
    compile(code) {
      compiled++;
      clock += 20;
      return code;
    },
  };
  const { s } = session({ compiler: slow, timers });
  const text = (n) => `<Text>{__ui_h(Badge, null, "<", ${n})}</Text>`;
  for (let i = 0; i < 50; i++) s.update(text(i), false);
  assert.equal(compiled, 1);
  clock += 200;
  timers.fireAll();
  assert.equal(compiled, 2);
  for (let i = 50; i < 60; i++) s.update(text(i), false);
  s.update(text(60), true);
  assert.equal(compiled, 3);
  const state = await settle(s);
  assert.equal(state.status, "ready");
  assert.equal(uiPlainText(state.nodes).includes("60"), true);
  s.dispose();
  assert.equal(timers.pending.size, 0);
});

test("whatever JSON a realm answers, the session stays up and draws only checked nodes", async () => {
  // A block can make its realm answer anything (`Object.prototype.toJSON`), so this boundary is fuzzed without one.
  let x = 20261222;
  const below = (n) => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) % n;
  };
  const pick = (list) => list[below(list.length)];
  const KEYS = ["nodes", "actions", "intervals", "load", "loop", "handlerError", "saved", "kind", "id", "type", "props", "children", "text", "code", "detail", "open", "slot", "ms", "$handler", "onClick", "options", "value", "label", "data", "src", "style", "path", "target", "url", "__proto__", "constructor", "length", "toString", "message"];
  const LEAVES = [null, true, false, 0, -1, 1e308, 1.5, "", "x", "element", "text", "error", "Button", "Choice", "Image", "reply", "open", "copy", "url", "file", "javascript:alert(1)", "../x", "0", "0#onClick", "$choose:0", "\ud800", "x".repeat(700), "__proto__"];
  const json = (depth) => {
    if (depth > 6 || below(4) === 0) return JSON.stringify(pick(LEAVES));
    if (below(2)) return `[${Array.from({ length: below(5) }, () => json(depth + 1)).join()}]`;
    return `{${Array.from({ length: below(7) }, () => `${JSON.stringify(pick(KEYS))}:${json(depth + 1)}`).join()}}`;
  };
  const node = (depth) => `{"kind":${JSON.stringify(pick(["element", "element", "text", "error"]))},"id":${JSON.stringify(pick(["0", "0.1", "", "z"]))},"type":${JSON.stringify(below(2) ? pick(["Button", "Choice", "Slider"]) : pick([...Object.keys(UI_CATALOG), "Nope"]))},"text":"t","props":${below(3) ? json(3) : '{"onClick":{"$handler":"h"},"onChange":{"$handler":"h"}}'},"children":[${depth > 4 ? "" : Array.from({ length: below(4) }, () => node(depth + 1)).join()}]}`;
  const answer = () => (below(8) ? `{"nodes":[${node(0)},${node(0)}],"intervals":${json(4)},"actions":${below(2) ? json(3) : '[{"kind":"copy","text":"c"},{"kind":"copy","text":"d"}]'},"saved":${json(5)}}` : json(0));
  const rejections = [];
  const onRejection = (e) => rejections.push(e);
  process.on("unhandledRejection", onRejection);
  const drawn = { nodes: 0, handlers: 0, actions: 0 };
  for (let round = 0; round < 1500; round++) {
    const { s, host } = session({ sandbox: { createRealm: () => ({ run: async () => ({ ok: true, value: answer() }), dispose() {} }) }, timers: fakeTimers() });
    s.update("<Text>x</Text>", true);
    await settle(s, 2);
    assert.deepEqual(host.actions, []);
    const refs = [];
    walk(s.state().nodes, (n) => {
      drawn.nodes++;
      assert.ok(Object.isFrozen(n) && typeof n.id === "string");
      if (n.kind !== "element") return assert.equal(typeof (n.text ?? n.message), "string");
      assert.ok(Object.hasOwn(UI_CATALOG, n.type) || FRAME_PARTS.has(n.type));
      for (const v of Object.values(n.props)) if (typeof v === "object" && v !== null && "$handler" in v) refs.push(v.$handler);
    });
    drawn.handlers += refs.length;
    for (const ref of refs.slice(0, 3)) {
      const before = host.actions.length;
      s.dispatch(ref, ["x"]);
      await settle(s, 2);
      const done = host.actions.slice(before).map((a) => a.kind);
      assert.equal(new Set(done).size, done.length, "one action of a kind per event");
      drawn.actions += done.length;
    }
    s.dispose();
  }
  process.off("unhandledRejection", onRejection);
  assert.deepEqual(rejections, []);
  assert.equal({}.x, undefined);
  // The fuzzer reaches past the first check.
  assert.ok(drawn.nodes > 5000 && drawn.handlers > 500 && drawn.actions > 50, JSON.stringify(drawn));
});

test("whole-trip draw back-pressure collapses streaming versions while drawing and resting, caps rest, and always lands the final state", async () => {
  let clock = 0;
  let compiles = 0;
  const timers = { ...fakeTimers(), now: () => clock };
  const compiler = {
    compile(code) {
      compiles++;
      return code;
    },
  };
  const sandbox = vmSandbox();
  const draws = [];
  const commits = [];
  const s = createUiBlockSession({
    compiler,
    sandbox,
    host: fakeHost(),
    timers,
    onPublish(rev, done) {
      draws.push({ rev, done });
    },
  });
  s.subscribe((st) => commits.push({ rev: st.revision, status: st.status, text: uiPlainText(st.nodes) }));

  const block = (n) => `<Text>{__ui_h(Badge, null, "<", ${n})}</Text>`;
  // Chunk 1: runs and publishes rev 1; draw is now in flight.
  s.update(block(1), false);
  await settle(s, 10);
  assert.equal(sandbox.runs, 1);
  assert.equal(commits.length, 1);
  assert.equal(compiles, 1);
  assert.equal(draws.length, 1);

  // 20 streaming chunks arrive while draw 1 is still in flight: all collapse with zero compiles or runs.
  for (let i = 2; i <= 21; i++) s.update(block(i), false);
  await settle(s, 10);
  assert.equal(sandbox.runs, 1);
  assert.equal(commits.length, 1);
  assert.equal(compiles, 1);

  // Draw 1 completes after 30 ms -> session rests 4 * 30 = 120 ms before starting the next streaming version.
  clock += 30;
  draws[0].done();
  await settle(s, 10);
  assert.equal(sandbox.runs, 1);
  assert.equal(commits.length, 1);
  const restTimers = [...timers.pending.values()].map((t) => t.ms);
  assert.deepEqual(restTimers, [120]);

  // More chunks arrive during rest: still collapsed into the newest source.
  for (let i = 22; i <= 26; i++) s.update(block(i), false);
  await settle(s, 10);
  assert.equal(sandbox.runs, 1);
  assert.equal(commits.length, 1);

  // Rest expires -> compiles and runs only the newest version (26).
  clock += 120;
  timers.fireAll();
  await settle(s, 10);
  assert.equal(sandbox.runs, 2);
  assert.equal(commits.length, 2);
  assert.equal(compiles, 2);
  assert.match(commits[1].text, /26/);

  // A very slow draw (200 ms) caps rest so the block keeps growing steadily.
  s.update(block(27), false);
  clock += 200;
  draws[1].done();
  await settle(s, 10);
  const cappedRest = [...timers.pending.values()].map((t) => t.ms);
  assert.equal(cappedRest.length, 1);
  assert.ok(cappedRest[0] <= 300, `expected capped rest <= 300 ms, got ${cappedRest[0]}`);

  // Final complete update arrives during rest: bypasses rest immediately and lands exact final state.
  s.update(block(99), true);
  await settle(s, 10);
  assert.equal(sandbox.runs, 3);
  assert.equal(commits.length, 3);
  assert.equal(s.state().status, "ready");
  assert.match(uiPlainText(s.state().nodes), /99/);

  // Re-sending the exact same final source (e.g. settled remount) does zero compiles, runs or commits.
  s.update(block(99), true);
  await settle(s, 10);
  assert.equal(sandbox.runs, 3);
  assert.equal(commits.length, 3);
  assert.equal(compiles, 3);

  // Late done() from an earlier revision is ignored.
  draws[1].done();
  await settle(s, 10);
  assert.equal(sandbox.runs, 3);
  s.dispose();
  assert.equal(timers.pending.size, 0);
});

test("a complete update wakes a version already parked in the queue behind a draw or rest", async () => {
  let clock = 0;
  const timers = { ...fakeTimers(), now: () => clock };
  const base = vmSandbox();
  let releaseFirst;
  let runCount = 0;
  const sandbox = {
    createRealm(limits, setup) {
      const realm = base.createRealm(limits, setup);
      return {
        async run(code) {
          runCount++;
          if (runCount === 1) await new Promise((r) => (releaseFirst = r));
          return realm.run(code);
        },
        dispose: () => realm.dispose(),
      };
    },
  };
  const draws = [];
  const s = createUiBlockSession({
    compiler: plainCompiler,
    sandbox,
    host: fakeHost(),
    timers,
    onPublish(rev, done) {
      draws.push({ rev, done });
    },
  });
  // Version 1 starts running in the sandbox; version 2 queues behind it while run 1 is still in flight.
  s.update(`<Text>one</Text>`, false);
  await settle(s, 5);
  s.update(`<Text>two</Text>`, false);
  // Run 1 finishes and publishes rev 1 -> drawing = true, so queued version 2 parks in the queue.
  releaseFirst();
  await settle(s, 10);
  assert.equal(runCount, 1);
  assert.equal(draws.length, 1);

  // Final complete update arrives while version 2 is still parked in the queue and draw 1 never finished.
  s.update(`<Text>final</Text>`, true);
  await settle(s, 10);
  assert.equal(runCount, 2);
  assert.equal(s.state().status, "ready");
  assert.equal(uiPlainText(s.state().nodes).trim(), "final");
  s.dispose();
  assert.equal(timers.pending.size, 0);
});

test("slider drag dispatches collapse while a draw is in flight, never build a backlog, and always land the last value", async () => {
  let clock = 0;
  const timers = { ...fakeTimers(), now: () => clock };
  const sandbox = vmSandbox();
  const draws = [];
  const s = createUiBlockSession({
    compiler: plainCompiler,
    sandbox,
    host: fakeHost(),
    timers,
    onPublish(rev, done) {
      draws.push({ rev, done });
    },
  });

  s.update(
    `<script>
      const [v, setV] = useState(0)
      const [clicks, setClicks] = useState(0)
      useInterval(() => {}, 100)
    </script>
    <Slider min={0} max={100} value={v} onChange={setV} />
    <Button onClick={() => setClicks(clicks + 1)}>{clicks}</Button>`,
    true,
  );
  await settle(s, 10);
  draws.at(-1).done();
  const slider = byType(s.state().nodes, "Slider");
  const button = byType(s.state().nodes, "Button");
  const baseRuns = sandbox.runs;

  // First drag step runs immediately and starts drawing.
  s.dispatch(slider.props.onChange.$handler, [10]);
  await settle(s, 10);
  assert.equal(sandbox.runs, baseRuns + 1);
  assert.equal(byType(s.state().nodes, "Slider").props.value, 10);

  // 25 drag steps arrive while that draw is still in flight (interleaved with the 100 ms interval tick): all collapse to 1 queued update.
  for (let v = 11; v <= 35; v++) {
    s.dispatch(slider.props.onChange.$handler, [v]);
    if (v === 20) {
      for (const [id, t] of [...timers.pending]) {
        if (t.ms <= 100) {
          timers.pending.delete(id);
          t.fn();
        }
      }
    }
  }
  await settle(s, 10);
  assert.equal(sandbox.runs, baseRuns + 1, "no backlog runs while drawing");

  // Draw finishes after 25 ms: collapsed drag value 35 runs immediately (no multi-100ms streaming rest).
  clock += 25;
  draws.at(-1).done();
  await settle(s, 10);
  assert.equal(sandbox.runs, baseRuns + 2);
  assert.equal(byType(s.state().nodes, "Slider").props.value, 35);

  // More steps up to release value 50 arrive while 35 is drawing; finishing draw runs the queued tick (no-op) and lands 50 in one slider run.
  for (let v = 36; v <= 50; v++) s.dispatch(slider.props.onChange.$handler, [v]);
  clock += 25;
  draws.at(-1).done();
  await settle(s, 10);
  assert.equal(sandbox.runs, baseRuns + 4);
  assert.equal(byType(s.state().nodes, "Slider").props.value, 50);

  // A discrete click is never blocked behind a pending draw.
  s.dispatch(button.props.onClick.$handler, []);
  await settle(s, 10);
  assert.equal(sandbox.runs, baseRuns + 5);
  assert.equal(uiPlainText(s.state().nodes).includes("1"), true);

  // If the client never calls done(), the draw safety timeout unblocks queued updates.
  s.dispatch(slider.props.onChange.$handler, [75]);
  await settle(s, 10);
  assert.equal(sandbox.runs, baseRuns + 5);
  timers.fireAll();
  await settle(s, 10);
  assert.equal(sandbox.runs, baseRuns + 6);
  assert.equal(byType(s.state().nodes, "Slider").props.value, 75);

  // A block that took 90 ms to draw leaves the thread to the control for 50 ms; then the newest value lands.
  s.dispatch(slider.props.onChange.$handler, [80]);
  s.dispatch(slider.props.onChange.$handler, [90]);
  clock += 90;
  draws.at(-1).done();
  await settle(s, 10);
  assert.equal(byType(s.state().nodes, "Slider").props.value, 75);
  clock += 50;
  timers.fireAll();
  await settle(s, 10);
  assert.equal(byType(s.state().nodes, "Slider").props.value, 90);

  s.dispose();
  assert.equal(timers.pending.size, 0);
});
