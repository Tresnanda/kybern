// A `Frame` on the phone: how large it stands, when several are a strip, what a drag in the viewer does, what stands in for glass,
// and what one canvas may cost.
import assert from "node:assert/strict";
import test from "node:test";
import { FRAME_INK, frameCanvas, frameInk, frameStyle } from "../../../packages/kybern-client/src/ui/frame.ts";
import { deviceSize, dragIntent, fitFrame, frameLimits, frameOf, frameSet, frostless, mostZoom, openScale, reach, stripStops, tallest, zoomedAt } from "../src/kui/render/frameFit.ts";
import { besideWords, itemsOf, piecesOf, rowFloors, trimmed, wholePixels, widthsOf } from "../src/kui/render/frameText.ts";

let id = 0;
const el = (type, props = {}, children = []) => ({ kind: "element", id: `${type}${id++}`, type, props, children });
const text = (value) => ({ kind: "text", id: `t${id++}`, text: value });
const box = (style, children = []) => el("FrameBox", { style }, children);
const words = (value, style = {}, more = {}) => el("FrameText", { style, ...more }, [text(value)]);
const phone = frameCanvas({ device: "phone" }), window = frameCanvas({ device: "window" });
/** Reply width and screen height of the phones people have, 320 to 430 points wide. */
const SCREENS = [[272, 568], [312, 800], [345, 852], [382, 932]];

test("one mockup stands clear of the screen's height and fits the reply", () => {
  for (const [width, screen] of SCREENS) {
    const k = fitFrame(phone, width, tallest(screen)), size = deviceSize(phone);
    assert.ok(size.width * k <= width && size.height * k <= screen * 0.8, `${width}`);
    assert.ok(17 * k >= 8.5, "its body text can be read");
    assert.equal(Math.round(deviceSize(window).width * fitFrame(window, width, tallest(screen))), width - 10);
  }
  assert.ok(deviceSize(phone).height * fitFrame(phone, 712, tallest(360)) < 360, "a phone on its side");
});

test("phones side by side are a strip with a slice of the next, a row where they are large enough", () => {
  for (const [width, screen] of SCREENS)
    for (const n of [2, 3]) {
      const set = frameSet(Array(n).fill(phone), width, screen);
      assert.equal(set.kind, "strip");
      const slice = width - set.page - set.gap;
      assert.ok(slice >= 16 && slice <= 32, `${width}: ${slice}`);
      const stops = stripStops(n, set.page, set.gap, width);
      assert.equal(stops[0], 0);
      assert.equal(stops[n - 1] + width, n * set.page + (n - 1) * set.gap, "the last one ends at the edge");
      // The second is as good as whole wherever it rests.
      assert.ok(stops[1] <= set.page + set.gap && stops[1] + width >= 2 * set.page + set.gap);
    }
  assert.equal(frameSet([phone, phone, phone], 712, 1180).kind, "row");
  // Wider than one phone can fill: as many whole ones as fit, still with a slice of the next and no hole between.
  for (const [n, width] of [[3, 504], [4, 504], [4, 680], [4, 712]]) {
    const set = frameSet(Array(n).fill(phone), width, 1180), slice = width - set.whole * (set.page + set.gap);
    assert.deepEqual([set.kind, set.whole], ["strip", 2]);
    assert.ok(slice >= 16 && slice <= 32 && set.gap <= 32 && set.page >= 200, `${n} in ${width}: ${JSON.stringify(set)}`);
  }
  assert.equal(frameSet([phone, phone, phone, phone], 780, 360).kind, "row", "on its side the phone is short, and all fit");
  assert.equal(frameSet([window, window], 345, 852).kind, "stack");
  // The first of three to arrive already stands where it will stay.
  assert.deepEqual(frameSet([phone], 345, 852, 3), frameSet([phone, phone, phone], 345, 852));
});

test("a cell is about a mockup when it holds one and only one", () => {
  const frame = el("Frame", { device: "phone" });
  assert.equal(frameOf(el("Stack", {}, [frame, el("Button", {}, [text("Pick")])])), frame);
  assert.equal(frameOf(el("Stack", {}, [frame, el("Frame")])), null);
  assert.equal(frameOf(el("Card", {}, [text("words")])), null);
});

test("opened: whole and no larger than life, or as wide as the screen when it is very tall", () => {
  assert.equal(openScale({ width: 408, height: 862 }, { width: 800, height: 1000 }), 1);
  assert.equal(openScale({ width: 408, height: 862 }, { width: 336, height: 700 }), 700 / 862);
  assert.equal(openScale({ width: 640, height: 2000 }, { width: 336, height: 700 }), 336 / 640);
  assert.ok(mostZoom(0.3) * 0.3 >= 1.4 && mostZoom(1) >= 2);
  assert.equal(reach(500, 300), 100);
  assert.equal(reach(200, 300), 0);
  // What lies under the fingers stays under them: a point 50 off the middle, zoomed twice, is 100 off; the picture moves back 50.
  assert.equal(zoomedAt(0, 50, 50, 2), -50);
  assert.equal(zoomedAt(-50, 50, 70, 1), -30);
});

test("a drag closes, moves the picture, or belongs to the list under it", () => {
  const rest = { zoomed: false, top: true, tall: false, listTop: -1 };
  assert.equal(dragIntent(2, 5, rest), "wait");
  assert.equal(dragIntent(2, 12, rest), "close");
  assert.equal(dragIntent(12, 2, rest), "leave");
  assert.equal(dragIntent(0, -12, rest), "leave");
  assert.equal(dragIntent(0, -12, { ...rest, tall: true }), "pan");
  assert.equal(dragIntent(0, 12, { ...rest, tall: true, top: false }), "pan");
  assert.equal(dragIntent(3, 12, { ...rest, zoomed: true, listTop: 0 }), "pan");
  assert.equal(dragIntent(0, 12, { ...rest, listTop: 40 }), "leave");
  assert.equal(dragIntent(0, 12, { ...rest, listTop: 0 }), "close");
  assert.equal(dragIntent(0, -12, { ...rest, listTop: 0 }), "leave");
});

test("glass without a blur is nearly solid and its words still read", () => {
  assert.equal(frostless("rgba(255,255,255,.72)", "#ffffff", "#0a0a0a"), "rgba(255, 255, 255, 0.97)");
  const dark = frostless("rgba(255,255,255,.1)", "#101014", "#ffffff").match(/[\d.]+/g).map(Number);
  assert.ok(dark[0] < 80 && dark[3] >= 0.9, "a light tint over a dark page stays dark under white words");
  const photo = frostless("rgba(255,255,255,.2)", "#e8e0d8", "#ffffff").match(/[\d.]+/g).map(Number);
  assert.ok(photo[0] < 120, "white words over a light ground get a dark one");
});

test("a canvas full of soft shadows, lists and huge drawings is held to what a phone can draw", () => {
  const svg = (w, h) => el("FrameSvg", { style: { width: w, height: h }, layers: [] });
  const plain = el("Frame", {}, [box({ boxShadow: "0 2px 8px #0003" }), svg(24, 24)]);
  assert.equal(frameLimits(plain, phone), frameLimits(el("Frame"), phone), "nothing over a limit: nothing to redraw");
  const many = frameLimits(el("Frame", {}, Array.from({ length: 80 }, () => box({ boxShadow: "0 2px 8px #0003" }))), phone);
  assert.equal(many.without.size, 16);
  const huge = Array.from({ length: 20 }, () => svg(2000, 2000));
  const { raster } = frameLimits(el("Frame", {}, huge), phone);
  const painted = huge.reduce((sum, n) => sum + 4e6 * raster.get(n.id) ** 2, 0);
  assert.ok(painted <= 1e6 && raster.get(huge[0].id) > 0 && raster.get(huge[19].id) === 0);
  assert.equal(frameLimits(el("Frame", {}, Array.from({ length: 12 }, () => box({ overflowY: "auto" }))), phone).without.size, 4);
});

test("words that stand together are one line, and what stands beside them is apart", () => {
  const kinds = (nodes, apart = false) => itemsOf(nodes, apart).map((item) => item.nodes.length);
  const bold = words("20%", { fontWeight: 700 }, { inline: true });
  assert.deepEqual(kinds([text("Save "), bold, text(" a year")]), [3]);
  assert.deepEqual(kinds([text("Save "), bold], true), [1, 1]);
  assert.deepEqual(kinds([words("Title"), words("Body")]), [1, 1]);
  assert.deepEqual(kinds([text("  "), box({}), text("after")]), [1, 1]);
  const pieces = trimmed(piecesOf([text("\n  Save "), bold, text(" a year \n")], FRAME_INK));
  assert.deepEqual(pieces.map((p) => p.text), ["Save ", "20%", " a year"]);
  const go = words("terms", {}, { inline: true, onClick: { $handler: "h" } });
  assert.equal(piecesOf([go], FRAME_INK)[0].press, go);
  assert.ok("node" in piecesOf([words("New", { padding: 4 }, { inline: true })], FRAME_INK)[0], "a pill is a box in the line");
});

test("a row gives way down to its longest word, never inside one", () => {
  const least = (node, ink = FRAME_INK) => widthsOf(node, ink).least;
  const label = box({ flexDirection: "row", gap: 8, padding: "0 10px" }, [words("New notifications"), box({ width: 40 })]);
  assert.ok(least(label) > 20 + 8 + 40 + 80 && least(label) < widthsOf(label, FRAME_INK).most);
  assert.equal(least(box({ overflow: "hidden" }, [words("Notifications")])), 0);
  assert.equal(least(box({ width: 30 }, [words("Notifications")])), 30);
  assert.ok(least(words("Settings"), frameInk(FRAME_INK, frameStyle({ fontSize: 32 }))) > least(words("Settings")));
  const button = (label, style = {}) => box({ padding: "10px 16px", ...style }, [words(label)]);
  const row = itemsOf([button("Continue"), button("Later")], true);
  assert.deepEqual(rowFloors(row, FRAME_INK, 400, 8), [undefined, undefined], "with room each is as wide as it is");
  const tight = rowFloors(row, FRAME_INK, 120, 8);
  assert.ok(tight[0] > 32 + 60 && tight[1] > 32 + 30);
  const tabs = itemsOf([button("Notifications", { flex: 1 }), button("Later", { flex: 1 })], true);
  assert.deepEqual(rowFloors(tabs, FRAME_INK, 400, 8), [undefined, undefined], "equal shares stay equal");
  assert.ok(rowFloors(tabs, FRAME_INK, 220, 8)[0] > 110, "until a word is wider than its share");
  assert.deepEqual(besideWords([text("Home")], FRAME_INK, { width: 300 }), { flexShrink: 0 });
  const long = besideWords([text("A long line that says what this row is for in full")], FRAME_INK, { width: 200 });
  assert.ok(long.flexShrink === 1 && long.minWidth > 20 && long.minWidth < 80);
});

test("Android's whole pixels do not make a line longer", () => {
  for (const density of [1.4, 2, 2.625, 3, 3.5])
    for (const size of [9.5, 11, 12, 13, 15, 17, 34]) {
      const { size: asked, spacing } = wholePixels(size, density), drawn = Math.ceil(asked * density) / density;
      assert.ok(drawn < size + 1e-9 && Math.abs(0.55 * drawn + spacing - 0.55 * size) < 0.01, `${size} at ${density}`);
    }
});
