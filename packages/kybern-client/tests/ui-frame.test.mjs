// A `Frame`'s style rules: what agents write as CSS, read into bounded numbers, and what untrusted code cannot get through them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createUiBlockSession } from "../src/ui/session.ts";
import { readColor, readGradient, readShadows } from "../src/ui/frameColor.ts";
import { FRAME, FRAME_INK, frameCanvas, frameInk, frameRows, frameScale, frameSize, frameStyle, inkLine, innerSize, paintOrder, rowWidths, scaleBox, trackWidths } from "../src/ui/frame.ts";
import { FRAME_PARTS, frameElement, frameSvg } from "../src/ui/frameParts.ts";
import { fakeHost, settle, sucraseCompiler, vmSandbox } from "./ui-fakes.mjs";

const el = (type, props = {}, children = []) => ({ kind: "element", id: "0", type, props, children });

test("colours in every spelling a mockup uses", () => {
  assert.deepEqual(readColor("#0a84ff"), [10, 132, 255, 1]);
  assert.deepEqual(readColor("#fff8"), [255, 255, 255, 136 / 255]);
  assert.deepEqual(readColor("rgba(0,0,0,.4)"), [0, 0, 0, 0.4]);
  assert.deepEqual(readColor("rgb(10 20 30 / 50%)"), [10, 20, 30, 0.5]);
  assert.deepEqual(readColor("hsl(120, 100%, 25%)"), [0, 128, 0, 1]);
  assert.deepEqual(readColor("oklch(1 0 0)"), [255, 255, 255, 1]);
  assert.deepEqual(readColor("Tomato"), [255, 99, 71, 1]);
  for (const bad of ["url(https://x)", "var(--a)", "constructor", "#12", "rgb(1,2)", "", 5, null]) assert.equal(readColor(bad), null);
});

test("gradients keep their stops in order and `transparent` fades its neighbour", () => {
  const g = readGradient("linear-gradient(to right, #f00, rgba(0,0,255,1) 60%, transparent)");
  assert.equal(g.angle, 90);
  assert.deepEqual(g.stops.map((s) => s.at), [0, 0.6, 1]);
  assert.deepEqual(g.stops[2].color, [0, 0, 255, 0]);
  const r = readGradient("radial-gradient(60px 40px at 70% 28%, #ffe9b0, transparent 70%)");
  assert.deepEqual([r.x, r.y, r.rx, r.ry, r.circle], ["70%", "28%", 60, 40, false]);
  assert.equal(readGradient("radial-gradient(circle at top, red, blue)").y, "0%");
  assert.equal(readGradient("linear-gradient(red)"), null);
  assert.equal(readGradient("conic-gradient(red, blue)"), null);
});

test("shorthands are read as CSS reads them", () => {
  const s = frameStyle({ padding: "8px 12px", margin: "0 auto", border: "1px solid #333", borderRadius: "28px 28px 0 0", flex: 1, gap: "4px 10px", inset: 0, position: "absolute" });
  assert.deepEqual([s.box.paddingTop, s.box.paddingRight, s.box.paddingBottom, s.box.paddingLeft], [8, 12, 8, 12]);
  assert.deepEqual(s.push, { right: true, left: true });
  assert.deepEqual([s.box.borderTopWidth, s.box.borderColor], [1, "rgba(51, 51, 51, 1)"]);
  assert.deepEqual([s.box.borderTopLeftRadius, s.box.borderBottomLeftRadius], [28, 0]);
  assert.deepEqual([s.box.flexGrow, s.box.flexShrink, s.box.flexBasis], [1, 1, 0]);
  assert.deepEqual([s.box.rowGap, s.box.columnGap, s.box.left, s.box.bottom], [4, 10, 0, 0]);
  // A flex box without a direction is a row, as in CSS; a plain box stacks, as a page does.
  assert.equal(frameStyle({ display: "flex" }).row, true);
  assert.equal(frameStyle({ gap: 8 }).row, false);
  assert.equal(frameStyle({ display: "flex", flexDirection: "column" }).row, false);
  assert.deepEqual(frameStyle({ position: "absolute", left: "50%", transform: "translateX(-50%)" }).place, { left: "50%", middleX: true });
});

test("shadows with no blur are rings around the box, the wider one outside", () => {
  const s = frameStyle({ boxShadow: "0 0 0 3px #fff, 0 0 0 6px #000, 0 8px 24px rgba(0,0,0,.4)" });
  assert.deepEqual(s.rings, [{ from: 0, to: 3, color: "rgba(255, 255, 255, 1)" }, { from: 3, to: 6, color: "rgba(0, 0, 0, 1)" }]);
  assert.deepEqual(s.shadows, [{ x: 0, y: 8, blur: 24, spread: 0, color: "rgba(0, 0, 0, 0.4)" }]);
});

test("a style cannot be larger than its bounds, name an address or reach a prototype", () => {
  const s = frameStyle({ width: 1e9, padding: 1e9, borderWidth: 1e9, borderRadius: 1e9, fontSize: 1e9, boxShadow: Array(50).fill("0 0 1e9px 9999px red").join(","), backdropFilter: "blur(9999px)", background: "url(https://evil.example/x.png) #123", __proto__: { x: 1 }, constructor: "x" });
  assert.equal(s.box.width, FRAME.length);
  assert.ok(s.box.paddingTop <= 1000 && s.box.borderTopWidth <= 40 && s.box.borderTopLeftRadius <= 2000 && s.ink.size <= 200);
  assert.ok(s.shadows.length <= 4 && s.shadows.every((x) => x.blur <= 120 && x.spread <= 100));
  assert.equal(s.backdrop.blur, 40);
  assert.equal(s.fill, "rgba(17, 34, 51, 1)");
  assert.ok(!JSON.stringify(s).includes("evil"));
  assert.deepEqual(readShadows("url(x) 0 0"), [{ x: 0, y: 0, blur: 0, spread: 0, color: "rgba(0, 0, 0, 0.25)" }]);
  assert.deepEqual(frameCanvas({ width: 1e9, height: -4 }), { device: "none", width: FRAME.most, height: FRAME.least, radius: 12 });
  for (const bad of [null, 5, "x", [], { width: "calc(100% - 3px)", color: "nope", transform: "matrix(1)" }]) assert.doesNotThrow(() => frameStyle(bad));
});

test("text style is handed down, and with no colour named it reads on the fill", () => {
  const dark = frameStyle({ background: "#0e0e10", fontSize: 20 }), title = frameStyle({ color: "#f00", letterSpacing: "-0.02em", lineHeight: 1.1 });
  const a = frameInk(FRAME_INK, dark);
  assert.equal(a.color, "rgba(245, 245, 247, 1)");
  assert.equal(frameInk(FRAME_INK, dark), a, "the same object for the same two");
  const b = frameInk(a, title);
  assert.deepEqual([b.color, b.size, b.spacing, inkLine(b)], ["rgba(255, 0, 0, 1)", 20, -0.4, 22]);
  assert.equal(frameInk(b, frameStyle({ background: "#fff" })).color, b.color);
  assert.equal(inkLine(frameInk(FRAME_INK, frameStyle({ lineHeight: 22 }))), 22);
  assert.equal(frameStyle({ background: "linear-gradient(#f00,#00f)", WebkitBackgroundClip: "text", color: "transparent" }).ink.color, "rgba(255, 0, 0, 1)");
});

test("a canvas is one picture at any size", () => {
  const window = frameCanvas({ device: "window" });
  assert.deepEqual([window.width, window.height], [1100, 700], "a window keeps the size the guide promises");
  const phone = frameCanvas({ device: "phone" });
  assert.deepEqual([phone.width, phone.height], [390, 844]);
  assert.equal(frameScale(phone, 195, 5000), 0.5);
  assert.equal(frameScale(phone, 5000, 5000), 1);
  assert.deepEqual(scaleBox({ width: 100, height: "50%", borderTopWidth: 1, flexGrow: 2, opacity: 0.5 }, 0.5), { width: 50, height: "50%", borderTopWidth: 1, flexGrow: 2, opacity: 0.5 });
});

test("sizes and grid columns are known without a layout", () => {
  const page = frameStyle({ padding: 28 }), inner = innerSize(page, frameSize(page, { width: 720 }, false));
  assert.equal(inner.width, 664);
  const grid = frameStyle({ display: "grid", gridTemplateColumns: "minmax(0,1fr) 300px" }).columns;
  assert.deepEqual(trackWidths(grid.tracks, 664, 28), [336, 300]);
  const cells = ["a", "b", "c", "d"].map((item) => ({ item, span: item === "c" ? 2 : 1 }));
  assert.deepEqual(frameRows(frameStyle({ gridTemplateColumns: "repeat(3, 1fr)" }).columns, cells, 300, 0).rows.map((r) => r.map((c) => c.item)), [["a", "b"], ["c", "d"]]);
  assert.equal(frameRows(frameStyle({ gridTemplateColumns: "repeat(auto-fill, minmax(140px, 1fr))" }).columns, cells, 300, 10).tracks.length, 2);
  const kinds = (...list) => list.map((x) => frameStyle(x));
  assert.deepEqual(rowWidths(kinds({ flex: 1 }, { width: 40 }, { flex: 2 }), 360, 10), [100, 40, 200]);
  assert.equal(rowWidths(kinds({ flex: 1 }, {}), 360, 10), null, "words of unknown width");
  // A box beside others is as wide as its words, up to the row; one that grows is as wide as the row says.
  assert.deepEqual(frameSize(frameStyle({}), { width: 300 }, true), { loose: 300 });
  assert.deepEqual(frameSize(frameStyle({ flex: 1 }), { width: 300 }, true), { under: 300 });
  assert.deepEqual(frameSize(frameStyle({}), { under: 300 }, true), { loose: 300 });
  assert.deepEqual(frameSize(frameStyle({}), { under: 300 }, false), { under: 300 });
});

test("an absolute box written first stands over what follows it, as in CSS", () => {
  const items = [["header", { position: "absolute" }], ["list", {}], ["glow", { position: "absolute", zIndex: -1 }], ["menu", { position: "absolute", zIndex: 5 }], ["toast", { position: "absolute" }]];
  assert.deepEqual(paintOrder(items, (i) => frameStyle(i[1])).map((i) => i[0]), ["glow", "list", "header", "toast", "menu"]);
});

test("an svg becomes masks of checked numbers, one for each colour in turn", () => {
  const { view, layers } = frameSvg(el("svg", { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 2 }, [
    el("path", { d: "M4 4h16" }), el("circle", { cx: 12, cy: 12, r: "4", fill: "#f00", stroke: "none" }), el("path", { d: 'M0 0"/><image href="https://evil.example"/>' }), el("image", { href: "https://evil.example" }), el("text", {}, []),
  ]));
  assert.equal(view, "0 0 24 24");
  assert.deepEqual(layers.map((l) => l.color), [undefined, "rgba(255, 0, 0, 1)"]);
  assert.ok(!JSON.stringify(layers).includes("evil"));
});

test("only what stands in a Frame is styled", { skip: sucraseCompiler ? false : "apps/gpuix has no sucrase" }, async () => {
  const s = createUiBlockSession({ compiler: sucraseCompiler, sandbox: vmSandbox(), host: fakeHost() });
  s.update(`<script>const [on, setOn] = useState(false)</script>
<div style={{ background: "red" }}><Text style={{ color: "red" }}>out</Text></div>
<Frame device="phone"><div style={{ padding: 8 }}><p>in</p><button onClick={() => setOn(true)}>go</button><Switch checked={on} onChange={setOn} /><Chart data={[]} /></div></Frame>
<Box>after</Box>`, true);
  const { nodes, status } = await settle(s);
  assert.equal(status, "ready");
  assert.ok(!JSON.stringify(nodes.filter((n) => n.type !== "Frame")).includes("red"));
  const types = [];
  const walk = (list) => list.forEach((n) => { if (n.kind === "element") { types.push(n.type); walk(n.children); } });
  walk(nodes);
  assert.deepEqual(types.filter((t) => FRAME_PARTS.has(t)), ["FrameBox", "FrameText", "FrameBox", "FrameBox", "FrameBox"]);
  assert.ok(types.includes("Chart") && !types.includes("Switch"));
  // A switch on a canvas is two boxes that say the other value.
  const box = nodes.find((n) => n.type === "Frame").children[0], toggle = box.children[2];
  assert.equal(toggle.props.send, true);
  s.dispatch(toggle.props.onClick.$handler, [true]);
  const after = await settle(s);
  assert.equal(after.nodes.find((n) => n.type === "Frame").children[0].children[2].props.send, false);
  assert.equal(after.nodes.find((n) => n.type === "Frame").children[0].children[0], box.children[0], "what did not change keeps its node");
  assert.equal(after.nodes.find((n) => n.type === "Frame").children[0].props, box.props, "and its props, when only what is in it changed");
});

test("pictures on a canvas keep their style and stay where they are, beside a gallery outside it", { skip: sucraseCompiler ? false : "apps/gpuix has no sucrase" }, async () => {
  const s = createUiBlockSession({ compiler: sucraseCompiler, sandbox: vmSandbox(), host: fakeHost() });
  const pair = `<Stack direction="row"><img src="a.png" style={{ width: 80, height: 50 }} /><img src="b.png" alt="b" /></Stack>`;
  s.update(`<Frame>${pair}</Frame>${pair}`, true);
  const { nodes } = await settle(s);
  assert.deepEqual(nodes[0].children.map((n) => [n.type, n.children.map((c) => c.type)]), [["FrameBox", ["FrameImage", "FrameImage"]]]);
  assert.deepEqual(nodes[0].children[0].children[0].props.style, { width: 80, height: 50 });
  assert.equal(nodes[1].type, "Gallery");
});

test("what a part is made of", () => {
  assert.equal(frameElement(el("Slider")), null);
  assert.equal(frameElement(el("Icon", { name: "chevron-left" })).type, "FrameSvg");
  assert.equal(frameElement(el("Icon", { name: "home", size: 22 })).props.style.width, 22);
  assert.equal(frameElement(el("img", { src: "a.png", width: 40 })).props.src, "a.png");
  assert.equal(frameElement(el("Box", { style: { [`x`]: { deep: 1 }, color: "red" } })).props.style.x, undefined);
});
