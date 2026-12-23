import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { UI_FIXTURES } from "../src/ui/fixtures/index.ts";
import { uiFixturePicture } from "../src/ui/fixtures/pictures.ts";
import { uiComparePair, uiComparePairs, uiGalleryParts, uiGuessShape, uiPictureCap, uiPictureRows, uiPictureSize } from "../src/ui/gallery.ts";
import { uiQr, uiQrName, uiQrPath, uiQrSide } from "../src/ui/qr.ts";
import { createUiBlockSession } from "../src/ui/session.ts";
import { uiPlainText, uiStaticText } from "../src/ui/text.ts";
import { fakeHost, settle, sucraseCompiler, vmSandbox } from "./ui-fakes.mjs";

const needsCompiler = { skip: sucraseCompiler ? false : "apps/gpuix has no install (sucrase)" };
async function run(source) {
  const s = createUiBlockSession({ compiler: sucraseCompiler, sandbox: vmSandbox(), host: fakeHost() });
  s.update(source, true);
  const state = await settle(s);
  s.dispose();
  return state.nodes;
}
const el = (type, props = {}, children = [], id = `${type}${JSON.stringify(props)}`) => ({ kind: "element", id, type, props, children });
const words = (value) => ({ kind: "text", id: `t:${value}`, text: value });
const image = (src, props = {}) => el("Image", { src, ...props });
const PHONE = 390 / 844, DESKTOP = 1.6;
const layout = (width) => ({ width, gap: 12 });
const across = (rows) => rows.map((row) => row.to - row.from);

test("pictures are understood however they are written", needsCompiler, async () => {
  const nodes = await run(`<script>const shots = [{ url: "a.png", title: "One" }, "b.png"]</script>
<Gallery images={shots}><Img src="c.png">Three</Img></Gallery>
<Compare before="x.png" after={{ src: "y.png", caption: "Now" }} />
<Grid columns={2}><Image src="g.png" /><Stack><Image src="h.png" /><Text>Hers</Text></Stack></Grid>
<Grid><Image src="i.png" /><Card title="No picture"><Text>words</Text></Card></Grid>
<QRCode data="https://example.com" title="Link" />`);
  const shown = nodes.map((n) => [n.type, n.type === "Gallery" ? uiGalleryParts(n.children).flatMap((p) => p.pictures.map((x) => [x.src, x.caption || x.label])) : n.props]);
  assert.deepEqual(shown.slice(0, 3), [
    ["Gallery", [["a.png", "One"], ["b.png", ""], ["c.png", "Three"]]],
    ["Gallery", [["x.png", "Before"], ["y.png", "Now"]]],
    ["Gallery", [["g.png", ""], ["h.png", "Hers"]]],
  ]);
  assert.equal(nodes[1].props.compare, true);
  assert.equal(nodes[3].type, "Grid");
  assert.deepEqual(shown[4], ["QrCode", { value: "https://example.com", label: "Link" }]);
});

test("a picture made from a list meets the same rules for its source as one written out", needsCompiler, async () => {
  const [gallery] = await run(`<Gallery images={["../../secret.png", "file:///etc/x.png", "//host/share.png", "data:image/png;base64,AAAA", "ok/a.png"]} />`);
  assert.deepEqual(gallery.children.map((n) => n.props.src), [undefined, undefined, undefined, undefined, "ok/a.png"]);
});

test("headings and titled cards start sections, words after a picture are its caption", () => {
  const parts = uiGalleryParts([
    el("Heading", {}, [words("Round 1")]), image("a.png"), el("Text", {}, [words("Alpha")]), image("b.png", { caption: "Beta" }), el("Text", {}, [words("Both are fine.")]),
    el("Card", { title: "Round 2" }, [image("c.png"), image("d.png")]), el("Card", { title: "Only" }, [image("e.png")]),
  ]);
  assert.deepEqual(parts.map((p) => (p.kind === "node" ? p.node.type ?? p.node.text : [p.title, ...p.pictures.map((x) => `${x.src}:${x.caption}`)])), [
    ["Round 1", "a.png:Alpha", "b.png:Beta"], "Text", ["Round 2", "c.png:", "d.png:", "e.png:Only"],
  ]);
});

test("phones stand several in a row, desktops one or two, and a row fills the width", () => {
  assert.deepEqual(across(uiPictureRows(Array(8).fill(PHONE), layout(680))), [4, 4]);
  assert.deepEqual(across(uiPictureRows(Array(8).fill(PHONE), layout(280))), [2, 2, 2, 2]);
  assert.deepEqual(across(uiPictureRows(Array(8).fill(DESKTOP), layout(680))), [2, 2, 2, 2]);
  assert.deepEqual(across(uiPictureRows([DESKTOP, DESKTOP], layout(280))), [1, 1]);
  // Never two and a stray for three of a shape where three fit or one does.
  for (const width of [280, 440, 680, 760]) for (const shape of [PHONE, DESKTOP]) assert.ok([1, 3].includes(across(uiPictureRows([shape, shape, shape], layout(width)))[0]), `${width} ${shape}`);
  const [row] = uiPictureRows([DESKTOP, PHONE], layout(680));
  assert.ok(Math.abs(row.height * (DESKTOP + PHONE) + 12 - 680) < 0.01);
});

test("every picture is in one row, inside the width and under the cap, whatever the shapes", () => {
  const some = [0.28, PHONE, 0.75, 1, 1.39, DESKTOP, 2.4, 6];
  for (const width of [120, 280, 440, 680, 760]) {
    for (const n of [1, 2, 3, 8, 37]) {
      for (let turn = 0; turn < some.length; turn++) {
        const shapes = Array.from({ length: n }, (_, i) => some[(i * 3 + turn) % some.length]);
        let at = 0;
        for (const row of uiPictureRows(shapes, layout(width))) {
          assert.equal(row.from, at);
          at = row.to;
          const drawn = shapes.slice(row.from, row.to).map((shape) => uiPictureSize(row, shape, width));
          const used = drawn.reduce((sum, size) => sum + size.width, 12 * (row.to - row.from - 1));
          assert.ok(used <= width + 0.01 && drawn.every((size, i) => size.height > 0 && size.height <= uiPictureCap(width) * 1.1 + 0.01 && Math.abs(size.width / size.height - shapes[row.from + i]) < 1e-6), `${width} ${n} ${turn}`);
        }
        assert.equal(at, n);
      }
    }
  }
});

test("before, after and a long phone page share a row, and the page is no sliver", () => {
  const shapes = [1440 / 900, 1440 / 1035, 390 / 1387];
  const rows = uiPictureRows(shapes, layout(640));
  assert.deepEqual(across(rows), [3]);
  assert.ok(uiPictureSize(rows[0], shapes[2], 640).width >= 80 && rows[0].height > 150);
});

test("a small picture is not blown up, and a long word under a phone gets its room", () => {
  assert.equal(uiPictureRows([1], { ...layout(680), most: [64] })[0].height, 64);
  const shapes = Array(4).fill(PHONE);
  const rows = uiPictureRows(shapes, { ...layout(440), words: [0, 140, 0, 0] });
  assert.ok(rows[0].height * PHONE >= 130);
});

test("a before and after share a scale and their top edge; a phone and a desktop share a height", () => {
  const pair = uiComparePair(1440 / 900, 1440 / 1035, layout(680));
  assert.equal(pair.stacked, false);
  assert.equal(pair.side[0].width, pair.side[1].width);
  assert.equal(pair.over[0].width, pair.over[1].width);
  assert.ok(pair.side[1].height > pair.side[0].height && pair.over[0].width > pair.side[0].width);
  assert.equal(uiComparePair(DESKTOP, DESKTOP, layout(280)).stacked, true);
  assert.equal(uiComparePair(PHONE, PHONE, layout(280)).stacked, false);
  const mixed = uiComparePair(DESKTOP, PHONE, layout(680));
  assert.ok(Math.abs(mixed.side[0].height - mixed.side[1].height) < 0.01);
  const { pairs, rest } = uiComparePairs(["a", "b", "c"]);
  assert.deepEqual([pairs, rest], [[["a", "b"]], ["c"]]);
});

test("a picture that has not loaded keeps the room its name or its neighbours suggest", () => {
  const picture = (over) => ({ id: "0", src: "a.png", alt: "", caption: "", label: "", ...over });
  assert.ok(uiGuessShape(picture({ caption: "Settings, phone" }), "none", [1.6]) < 0.5);
  assert.equal(uiGuessShape(picture({ size: { width: 300, height: 100 } }), "none", []), 3);
  assert.equal(uiGuessShape(picture(), "none", [0.7, 0.75, 0.8]), 0.75);
});

// Checked against two other encoders (qrcode-generator at the same mask) and read back with OpenCV.
const long = (n) => Array.from({ length: n }, (_, i) => String.fromCharCode(33 + ((i * 37 + n) % 90))).join("");
const QR_VECTORS = [
  ["HELLO WORLD", 1, 4, "2d21897bf5a7ac60"],
  [long(14), 1, 6, "bc8a0a36dd8a867b"],
  [long(122), 7, 3, "0ba5d28a53eeff73"],
  [long(213), 10, 2, "3c36f892663114a3"],
  [long(666), 20, 2, "8ba9a3d31fe342e1"],
  [long(2331), 40, 6, "52659d2e71034f77"],
];
test("QR codes match known ones", () => {
  for (const [value, version, mask, sha] of QR_VECTORS) {
    const code = uiQr(value);
    const rows = Array.from({ length: code.size }, (_, y) => code.modules.slice(y * code.size, (y + 1) * code.size).join(""));
    assert.deepEqual([code.version, code.mask, createHash("sha256").update(rows.join("\n")).digest("hex").slice(0, 16)], [version, mask, sha]);
  }
  assert.equal(uiQr(""), null);
  assert.equal(uiQr(long(2332)), null);
});

test("a code has its quiet zone, whole modules, and never says what it encodes", needsCompiler, async () => {
  const secret = "otpauth://totp/Example:sam?secret=JBSWY3DPEHPK3PXP";
  const code = uiQr(secret);
  assert.ok(uiQrPath(code).startsWith("M4 4h7v1h-7z"));
  for (const room of [120, 280, 680]) {
    const side = uiQrSide(code, 200, room);
    assert.ok(side <= room && side % (code.size + 8) === 0);
  }
  assert.equal(uiQrName(secret, `Scan ${secret}`), "QR code");
  assert.equal(uiQrName(secret, "Sign-in code"), "QR code: Sign-in code");
  for (const source of [`<QrCode value="${secret}" label="Sign-in code" />`, `<QrCode>${secret}</QrCode>`]) {
    assert.ok(!uiPlainText(await run(source)).includes("JBSWY"));
    assert.ok(!uiStaticText(source).includes("JBSWY"));
  }
});

test("the fixtures' pictures are there, except the one that is meant to be missing", needsCompiler, async () => {
  const missing = [];
  const look = (nodes) => { for (const n of nodes) if (n.kind === "element") { if (n.type === "Image" && !uiFixturePicture(n.props.src)) missing.push(n.props.src); look(n.children); } };
  for (const { source } of UI_FIXTURES) look(await run(source));
  assert.deepEqual(missing, ["ui-fixtures/missing.png"]);
});
