import assert from "node:assert/strict";
import test from "node:test";
import { chartModel, closest } from "../src/kui/render/chartModel.ts";
import { arrange, cellFile, cellNeed, fileLabel, fitColumns, fitTable, isClock, rowWithNote, splitQuantity } from "../src/kui/render/metrics.ts";
import { settling } from "../src/kui/settle.ts";

const el = (type, props = {}, children = [], id = type) => ({ kind: "element", id, type, props, children });
const text = (value) => ({ kind: "text", id: `t:${value}`, text: value });

test("each reader event resolves with the run that answered it", async () => {
  const queue = settling("__ui_dispatch(");
  const realm = queue.watch({ run: async () => ({ ok: true, value: "{}" }), dispose() {} });
  const order = [];
  const first = queue.sent().then((acts) => order.push(["first", acts]));
  const second = queue.sent().then((acts) => order.push(["second", acts]));
  // A timer or a new version runs in between: it answers nobody.
  await realm.run('__ui_tick(0, "{}")');
  await realm.run('__ui_render("{}", "__ui_dispatch(");\n__ui_dispatch("a", "[]")');
  queue.acted("copy");
  await first;
  assert.deepEqual(order, [["first", ["copy"]]]);
  await realm.run('__ui_dispatch("b", "[]")');
  await second;
  assert.deepEqual(order[1], ["second", []]);
});

test("a figure keeps its unit apart", () => {
  assert.deepEqual(splitQuantity("5.84 min/km"), { number: "5.84", unit: "min/km" });
  assert.deepEqual(splitQuantity("311°"), { number: "311°", unit: "" });
  assert.equal(splitQuantity("14° / 7°"), null);
  assert.ok(isClock("25:00") && !isClock("9:00 London"));
});

test("a long series is thinned, and the block still hears its own indexes", () => {
  const data = Array.from({ length: 2000 }, (_, i) => ({ t: i, v: i === 1210 ? 400 : 100 + (i % 37) }));
  const model = chartModel(el("Chart", { kind: "line", data, x: "t", y: ["v"], unit: "ms", selected: 1701 }));
  assert.ok(model.names.length <= 410);
  assert.equal(model.total, 2000);
  assert.ok(model.source.includes(1210) && model.source.includes(1701));
  assert.equal(model.source[closest(model.source, 1701)], 1701);
  assert.equal(model.names[closest(model.source, 1701)], "1701");
});

test("scatter points stand in order whatever order the block lists them in", () => {
  const model = chartModel(el("Chart", { kind: "scatter", data: [{ x: 5, y: 1 }, { x: 2, y: 3 }, { x: 9, y: "4 ms" }], x: "x", y: ["y"] }));
  assert.deepEqual(model.source, [1, 0, 2]);
  assert.deepEqual(model.numericX, [2, 5, 9]);
  assert.deepEqual(model.series[0].values, [3, 1, 4]);
  assert.equal(model.series[0].unit, "ms");
});

test("columns go before their content breaks", () => {
  const stats = ["29.2 min", "28.9 min", "5.84 min/km"].map((value, i) => el("Stat", { value, label: "x" }, [], String(i)));
  assert.equal(fitColumns(stats, 364, 12, 3, 1).columns, 3);
  // At twice the text size the same row gives up columns; nothing shrinks to stay.
  assert.ok(fitColumns(stats, 364, 12, 3, 2).columns < 3);
  const cards = ["a", "b", "c"].map((id) => el("Card", { title: id }, [el("Text", { size: "sm" }, [text("Rain 70% · wind 18 km/h")])], id));
  assert.ok(fitColumns(cards, 364, 12, 3, 1).columns < 3);
  assert.equal(fitColumns(cards, 712, 12, 3, 1).columns, 3);
  // Three cards are a row or a column, never two and one.
  assert.equal(fitColumns(cards.slice(0, 2), 500, 12, 2, 1).columns, 2);
  assert.equal(fitColumns(cards, 500, 12, 3, 1).columns, 1);
  // A drawing wants its own width, not a wide column: three small ones stand side by side where there is room.
  const drawings = [1, 2, 3].map((i) => el("Drawing", { width: 180, height: 120 }, [], String(i)));
  assert.equal(fitColumns(drawings, 712, 12, 3, 1).columns, 3);
  assert.equal(fitColumns(drawings, 364, 12, 3, 1).columns, 2);
});

test("a table fills the reply, and scrolls only when its words cannot wrap any further", () => {
  const need = (natural, numeric, word = natural, body = natural) => ({ natural, body, numeric, word });
  const fits = fitTable([need(90, false), need(50, true), need(60, true)], 364, 20);
  assert.equal(fits.scrolls, false);
  assert.ok(Math.abs(fits.widths.reduce((a, b) => a + b, 0) + 40 - 364) <= 2);
  assert.deepEqual(fits.widths.slice(1), [50, 60]);
  assert.equal(fitTable([need(400, false, 80), need(50, true)], 320, 20).scrolls, false);
  // A long heading wraps before a name in the first column does.
  const headed = fitTable([need(105, false, 70), need(140, false, 60, 90), need(100, false, 60, 90)], 330, 20);
  assert.ok(headed.widths[0] >= 105 && !headed.scrolls);
  assert.equal(fitTable(Array.from({ length: 6 }, () => need(120, false)), 320, 20).scrolls, true);
  // Four short columns stand closer before they scroll.
  const four = fitTable([need(56, false), need(130, false, 78), need(70, true, 40, 60), need(105, true, 72, 34)], 312, 20);
  assert.ok(!four.scrolls && four.gap >= 12 && four.gap < 20);
  // A table that does scroll is cut inside a column, where it shows there is more.
  for (const width of [272, 312, 364]) {
    const fit = fitTable(Array.from({ length: 7 }, (_, i) => need(60 + i * 9, i % 2 === 1)), width, 20, 24);
    let x = fit.widths[0];
    const cut = fit.widths.slice(1).some((w) => ((x += fit.gap), (x += w), width + 24 > x - w * 0.8 && width + 24 < x - w * 0.2));
    assert.ok(fit.scrolls && cut, `cut at ${width}`);
  }
});

test("a file alone in a cell is a link as wide as its path, and gives up its folders first", () => {
  const file = el("File", { path: "src/upload/worker.test.ts", line: 12 });
  assert.equal(cellFile([text(" "), file, text("\n")]), file);
  assert.equal(cellFile([file, text(" the queue")]), null);
  assert.equal(cellFile([el("File", {})]), null);
  assert.equal(fileLabel(file), "src/upload/worker.test.ts:12");
  assert.equal(fileLabel(el("File", { path: "a.ts" })), "a.ts");
  const need = cellNeed(fileLabel(file), [file], 15, false, 1);
  const plain = cellNeed(fileLabel(file), undefined, 15, false, 1);
  assert.equal(need.body, plain.body);
  assert.ok(need.word < need.body && need.word > cellNeed("worker.test.ts", undefined, 15, false, 1).body);
});

test("a badge in a cell is as wide as its words and its own edge", () => {
  const badge = el("Badge", { tone: "warning" }, [text("Behind a Node flag")]);
  const need = cellNeed("Behind a Node flag", [badge], 15, false, 1);
  // A short one stays whole; a long one wraps between words and leaves the table its columns.
  const short = cellNeed("Poor fit", [el("Badge", {}, [text("Poor fit")])], 15, false, 1);
  assert.equal(short.word, short.body);
  assert.ok(need.word < need.body && need.word > cellNeed("Behind", undefined, 13, true, 1).body);
});

test("project rows join into one list, with an item's note inside its row", () => {
  const nodes = [el("Text", {}, [text("a")]), el("File", {}, [], "f1"), text("\n  "), el("Diff", {}, [], "d1"), el("Details", {}, [], "x"), el("Details", {}, [], "y")];
  assert.deepEqual(arrange(nodes).map((a) => [a.kind, a.nodes?.length ?? 1]), [["node", 1], ["rows", 2], ["details", 2]]);
  const item = el("Item", {}, [text(" "), el("File", {}, [], "f"), text(" The note.")]);
  assert.equal(rowWithNote(item).row.type, "File");
  assert.equal(rowWithNote(item).note.length, 1);
  assert.equal(rowWithNote(el("Item", {}, [text("plain")])), null);
});
