import assert from "node:assert/strict";
import { test } from "node:test";
import { catalog } from "./adapter.mjs";
import { catalogFindings, parseBlock, uiFences } from "./static.mjs";

test("a well-formed block parses clean, JSX inside expressions included", () => {
  const md = [
    "Runs:",
    "```ui",
    "<script>",
    "  const runs = [{ day: 'Dec 2', min: 31.4 }]",
    "  const [pick, setPick] = useState(0)",
    "</script>",
    '<Chart kind="line" data={runs} x="day" y="min" selected={pick} onSelect={setPick} />',
    '<Stack direction="row">',
    "  {runs.map(r => <Badge tone=\"info\">Don't {r.day}</Badge>)}",
    "</Stack>",
    "```",
    "after",
  ].join("\n");
  const [fence] = uiFences(md);
  assert.ok(fence.closed);
  const parsed = parseBlock(fence.body);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.elements.map((e) => e.name), ["Chart", "Stack", "Badge"]);
  assert.equal(fence.body.slice(0, parsed.firstElementAt).trimEnd().endsWith("/>"), true);
  assert.deepEqual(catalogFindings(parsed, catalog).unknownComponents, []);
});

test("broken blocks name what is wrong", () => {
  const kinds = (src) => parseBlock(src).errors.map((e) => e.kind);
  assert.deepEqual(kinds("<Stack><Text>hi</Stack>"), ["unbalanced", "unclosed"]);
  assert.deepEqual(kinds("<Stat value={a +} />"), ["expr-syntax"]);
  assert.deepEqual(kinds("<script>const x = </script><Text />"), ["script-syntax"]);
  assert.deepEqual(kinds('<Stat label="x'), ["unfinished"]);
});

test("unknown components, HTML tags and pixel styling are found", () => {
  const f = catalogFindings(parseBlock('<Card style={{ padding: 4 }}><div /><Sparkline /><Text tone="#ff0000" size="12px" /></Card>'), catalog);
  assert.deepEqual(f.unknownComponents, ["Sparkline"]);
  assert.deepEqual(f.htmlTags, ["div"]);
  assert.deepEqual(f.styling, ["Card.style", "Text.tone=#ff0000", "Text.size=12px"]);
  assert.deepEqual(f.wrongValues, ['Text.tone="#ff0000"', 'Text.size="12px"']);
  // A change may be written with its unit; a number may not be a word.
  assert.deepEqual(catalogFindings(parseBlock('<Stat value="1" delta="-2:30" better="Down" /><Grid columns="two" />'), catalog).wrongValues, ['Grid.columns="two"']);
});

test("a mockup's own styles and tags are fine inside a Frame, and only there", () => {
  const f = catalogFindings(parseBlock('<Frame device="phone"><Box style={{ padding: 4 }}><div /></Box></Frame><Card style={{ padding: 4 }} />'), catalog);
  assert.deepEqual(f.htmlTags, []);
  assert.deepEqual(f.styling, ["Card.style"]);
});
