import assert from "node:assert/strict";
import test from "node:test";
import { createUiSplitter, splitUiSource } from "../src/ui/stream.ts";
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

// ---- hostile and broken input ----------------------------------------------------------------------------------------

/** A string that counts the characters read from it, so "takes quadratic time" is a number and not a stopwatch. */
function counted(text) {
  const cost = { chars: 0 };
  const source = new Proxy(Object(text), {
    get(_target, key) {
      if (key === "length") return text.length;
      if (typeof key === "string" && /^\d+$/.test(key)) {
        cost.chars++;
        return text[key];
      }
      const value = text[key];
      if (typeof value !== "function") return value;
      return (...args) => {
        const result = value.apply(text, args);
        if (key === "indexOf") cost.chars += (result < 0 ? text.length : result) - (args[1] ?? 0) + 1;
        else if (key === "startsWith") cost.chars += args[0].length;
        else cost.chars += typeof result === "string" ? result.length : text.length;
        return result;
      };
    },
  });
  return { source, cost };
}

const HOSTILE = {
  "one tag inside another": "<a>",
  "expressions inside elements": "{<a>",
  "templates inside templates": "`${",
  "expression templates": "{`${",
  "empty scripts": "<script></script>",
  "scripts that never close": "<script>",
  "almost closing scripts": "<script></scrip",
  "stray closing tags": "</a>",
  "closers that close nothing": "<a></b>",
  "open comments": "<!--",
  "open block comments": "{/*",
  "quotes": `<a b="`,
  "lone angles": "a < b ",
  "attributes": "<a b=c ",
  "slashes": "{/ / / ",
  "brackets": "{[({",
  "spaces": "        ",
  "closing braces": "}}}}",
};

test("64 KB of anything reads in linear time and never throws", () => {
  for (const [name, unit] of Object.entries(HOSTILE)) {
    for (const lead of ["", "<Text>", "<script>x</script><Card>{"]) {
      const text = lead + unit.repeat(Math.floor((64 * 1024) / unit.length));
      for (const complete of [false, true]) {
        const { source, cost } = counted(text);
        const split = splitUiSource(source, complete);
        programParts(split);
        assert.ok(cost.chars < 64 * text.length, `${name} after "${lead}": ${Math.round(cost.chars / text.length)} reads per character`);
        assert.ok(split.problems.length <= 8, name);
      }
    }
  }
});

test("a block nested past the parser's limit keeps what came before it", () => {
  const { pieces, problems } = splitUiSource(`<Text>first</Text>${"<Stack>".repeat(5000)}`, true);
  assert.equal(pieces.length, 1);
  assert.match(problems.join(" "), /levels deep/);
});

/** Repeatable randomness. */
function random(seed) {
  let x = seed >>> 0 || 1;
  return (n) => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) % n;
  };
}

test("cut, spliced and garbled fixtures split without throwing, and a longer prefix never moves a settled piece", () => {
  const next = random(20261222);
  const junk = ["<", ">", "{", "}", "`", "${", "/*", "*/", "//", '"', "'", "</", "/>", "<script>", "</script>", "\\", "\n", "&#x0;", "<!--", "=>"];
  for (let round = 0; round < 600; round++) {
    const a = UI_FIXTURES[next(UI_FIXTURES.length)].source;
    const b = UI_FIXTURES[next(UI_FIXTURES.length)].source;
    let text = a.slice(0, next(a.length)) + b.slice(next(b.length));
    for (let k = next(6); k > 0; k--) {
      const at = next(text.length + 1);
      text = text.slice(0, at) + junk[next(junk.length)] + text.slice(at + next(3));
    }
    programParts(splitUiSource(text, true));
    const cut = next(text.length + 1);
    const early = splitUiSource(text.slice(0, cut), false);
    const late = splitUiSource(text, false);
    // Every piece but the last is final: its place in the block, and so every id under it, stays.
    for (const [i, piece] of early.pieces.slice(0, -1).entries()) {
      assert.equal(late.pieces[i]?.start, piece.start, `round ${round}: piece ${i} moved`);
    }
  }
});

test("incremental splitter matches full splitUiSource on every fixture prefix and reuses settled pieces", () => {
  for (const { name, source } of UI_FIXTURES) {
    const splitter = createUiSplitter();
    let prev = null;
    for (let i = 0; i <= source.length; i += 7) {
      const prefix = source.slice(0, i);
      const inc = splitter.split(prefix, false);
      const full = splitUiSource(prefix, false);
      assert.deepEqual(inc, full, `${name}@${i}`);
      if (prev) {
        // Every previously settled piece keeps its exact object identity.
        for (let k = 0; k < prev.pieces.length && prev.pieces[k].start < prev.settled; k++) {
          assert.equal(inc.pieces[k], prev.pieces[k], `${name}@${i} piece ${k} identity`);
        }
      }
      prev = inc;
    }
    const done = splitter.split(source, true);
    assert.deepEqual(done, splitUiSource(source, true), `${name} complete`);
    // Exact repeat hits the cached split.
    assert.equal(splitter.split(source, true), done, `${name} repeat`);
  }
});
