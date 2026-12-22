import assert from "node:assert/strict";
import test from "node:test";
import { uiNameIsUnit, uiWithUnit } from "../src/ui/catalog.ts";
import { leftOut, thinned } from "../src/ui/draw.ts";

test("a thinned series keeps its ends, a one-point spike, a one-point dip and a gap", () => {
  const values = Array.from({ length: 20_000 }, (_, i) => (i === 7_331 ? 900 : i === 12_002 ? -900 : i > 15_000 && i < 16_000 ? NaN : Math.sin(i / 50)));
  const kept = thinned([values, values.map((v) => v / 2)], 400);
  assert.ok(kept.length <= 400 && kept.length > 100, `${kept.length} points`);
  for (const i of [0, 7_331, 12_002, 19_999]) assert.ok(kept.includes(i), `lost ${i}`);
  assert.ok(kept.some((i) => Number.isNaN(values[i])), "the gap closed");
  assert.deepEqual(kept, [...kept].sort((a, b) => a - b));
});

test("data that fits is drawn as it is", () => {
  assert.deepEqual(thinned([[3, 1, 2]], 400), [0, 1, 2]);
  assert.deepEqual(thinned([], 400), []);
  assert.equal(leftOut(12, 12, "rows"), null);
  assert.equal(leftOut(200, 5000, "rows"), "Showing 200 of 5,000 rows");
});

test("a chart's value reads with its unit", () => {
  assert.equal(uiWithUnit(29.2, "min"), "29.2 min");
  assert.deepEqual([["minutes", "min"], ["Seconds", "s"], ["min", "min"], ["Minimum", "min"], ["size", "KB"], ["p95", "ms"], ["value", ""]].map(([name, unit]) => uiNameIsUnit(name, unit)), [true, true, true, false, false, false, false]);
  assert.equal(uiWithUnit(-6, "%"), "−6%");
  assert.equal(uiWithUnit(14, "°C"), "14°C");
  assert.equal(uiWithUnit(-1284.5, "$"), "−$1,284.50");
  assert.equal(uiWithUnit(41, "$"), "$41");
  assert.equal(uiWithUnit("2M", "€"), "€2M");
  assert.equal(uiWithUnit(7.3, "M"), "7.3M");
  assert.equal(uiWithUnit(5, "MB"), "5 MB");
  assert.equal(uiWithUnit(1200), "1,200");
});
