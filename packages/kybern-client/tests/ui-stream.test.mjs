import assert from "node:assert/strict";
import test from "node:test";
import { splitUiSource } from "../src/ui/stream.ts";
import { programParts } from "../src/ui/program.ts";
import { UI_FIXTURES } from "../src/ui/fixtures/index.ts";

const markup = (split) => split.pieces.filter((p) => p.kind === "markup").map((p) => p.node);

test("every prefix of every fixture splits, and the whole fixture reads cleanly", () => {
  for (const { name, source } of UI_FIXTURES) {
    let settled = 0;
    for (let i = 0; i <= source.length; i++) {
      const split = splitUiSource(source.slice(0, i), false);
      assert.ok(split.settled <= i && split.settled >= settled, `${name}@${i}`);
      settled = split.settled;
      programParts(split);
    }
    const done = splitUiSource(source, true);
    assert.deepEqual(done.problems, [], name);
    assert.equal(done.pending, false, name);
  }
});

test("an open element keeps the children it has and is marked open; a half-written tag waits", () => {
  const src = `<Stack gap="sm"><Text>Hello wor`;
  const [stack] = markup(splitUiSource(src, false));
  assert.equal(stack.name, "Stack");
  assert.equal(stack.open, true);
  assert.equal(stack.children[0].name, "Text");
  assert.equal(stack.children[0].open, true);
  assert.equal(stack.children[0].children[0].raw, "Hello wor");

  const half = splitUiSource(`<Stack><Stat label="Be`, false);
  assert.equal(markup(half)[0].children.length, 0);
  assert.equal(half.pending, true);
  assert.equal(markup(splitUiSource(`<Stat label="Best`, false)).length, 0);
  assert.equal(markup(splitUiSource(`<Stat value={runs.map(r =>`, false)).length, 0);

  const done = markup(splitUiSource(src, true))[0];
  assert.equal(done.open, false);
  assert.equal(done.children[0].open, false);
});

test("expressions end at their own brace, past strings, templates, comments, regexes and JSX", () => {
  const cases = [
    [`{items.map(i => <Stat label="}" value={i.v} />)}`, `items.map(i => <Stat label="}" value={i.v} />)`],
    [`{"a } b <c"}`, `"a } b <c"`],
    ["{`x ${y + `}`} }`}", "`x ${y + `}`} }`"],
    [`{a /* } */ + b // }\n}`, `a /* } */ + b // }\n`],
    [`{s.replace(/[}<]/g, "")}`, `s.replace(/[}<]/g, "")`],
    [`{n < 3 ? "few" : "many"}`, `n < 3 ? "few" : "many"`],
    [`{list.map(x => <Item key={x}>it's {x} > 2 {"}"}</Item>)}`, `list.map(x => <Item key={x}>it's {x} > 2 {"}"}</Item>)`],
    [`{ok && <><Badge/><Badge/></>}`, `ok && <><Badge/><Badge/></>`],
    [`{{ a: { b: 1 } }.a.b}`, `{ a: { b: 1 } }.a.b`],
  ];
  for (const [src, code] of cases) {
    const split = splitUiSource(`<Text>${src}</Text>`, false);
    const text = markup(split)[0];
    assert.equal(text.open, false, src);
    assert.equal(text.children[0].kind, "expr", src);
    assert.equal(text.children[0].code, code, src);
    // Every shorter prefix of the expression waits.
    for (let i = 1; i < src.length; i++) {
      const partial = markup(splitUiSource(`<Text>${src.slice(0, i)}`, false))[0];
      assert.equal(partial.children.filter((c) => c.kind === "expr").length, 0, `${src} @${i}`);
    }
  }
});

test("attributes: strings with entities, expressions, bare flags, spreads, self-closing tags and fragments", () => {
  const [el] = markup(splitUiSource(`<Callout tone="warning" title="A &amp; B" open data={{ a: ">" }} {...rest} />`, false));
  assert.deepEqual(el.attrs, [
    { kind: "string", name: "tone", value: "warning" },
    { kind: "string", name: "title", value: "A & B" },
    { kind: "bare", name: "open" },
    { kind: "expr", name: "data", code: `{ a: ">" }` },
    { kind: "spread", code: "rest" },
  ]);
  assert.equal(el.open, false);
  const [frag] = markup(splitUiSource(`<><Badge>a</Badge></>`, false));
  assert.equal(frag.name, "");
  assert.equal(frag.children[0].name, "Badge");
});

test("scripts are pieces in source order; a script waits until closed; one inside an element runs before it", () => {
  const src = `<script>const a = "</Stack>"; const b = a < 2</script><Text>{a}</Text><script>let c = 1`;
  const split = splitUiSource(src, false);
  assert.deepEqual(split.pieces.map((p) => p.kind), ["script", "markup"]);
  assert.equal(split.pieces[0].code, `const a = "</Stack>"; const b = a < 2`);
  assert.equal(split.pending, true);
  const nested = splitUiSource(`<Card><script>const x = 1</script><Text>{x}</Text></Card>`, true);
  assert.equal(nested.pieces[0].scripts[0].code, "const x = 1");
  assert.deepEqual(programParts(nested).map((p) => p.kind), ["script", "markup"]);
});

test("a complete block is lenient: mismatched closing tags close what they can, stray ones are reported", () => {
  const split = splitUiSource(`<Stack><Text>a</Stack><Badge>b</Badge></Card>`, true);
  const [stack, badge] = markup(split);
  assert.equal(stack.children[0].name, "Text");
  assert.equal(badge.name, "Badge");
  assert.equal(split.problems.length, 1);
  const unfinished = splitUiSource(`<Text>{a +</Text>`, true);
  assert.equal(unfinished.problems.length, 1);
});
