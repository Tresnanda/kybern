import assert from "node:assert/strict";
import test from "node:test";
import { effortLabel, modelPickerRows } from "../src/features/modelPickerModel.ts";

const catalog = [
  { id: "opus", display_name: "Claude Opus", description: "Most capable", efforts: ["low", "high"] },
  { id: "haiku", display_name: "Claude Haiku", description: "Fastest" },
];

test("an effort reads as a short label", () => {
  assert.equal(effortLabel("xhigh"), "Extra high");
  assert.equal(effortLabel("high"), "High");
  assert.equal(effortLabel(""), "Default");
});

test("the model picker keeps Agent default, resolves the checkmark and offers an exact ID", () => {
  const all = modelPickerRows(catalog, "opus", "");
  assert.deepEqual(all.rows.map((row) => row.id), ["", "opus", "haiku"]);
  assert.equal(all.selectedId, "opus");
  assert.equal(all.customId, null);

  assert.equal(modelPickerRows(catalog, null, "").selectedId, "", "no model is Agent default");

  const search = modelPickerRows(catalog, "opus", "haiku");
  assert.deepEqual(search.rows.map((row) => row.id), ["haiku"]);

  const exact = modelPickerRows(catalog, "opus", "claude-opus-4-8");
  assert.equal(exact.customId, "claude-opus-4-8");

  const unlisted = modelPickerRows(catalog, "claude-opus-4-8", "");
  assert.equal(unlisted.rows[1].custom, true, "a selected model the catalog lacks stays listed");
  assert.equal(unlisted.selectedId, "claude-opus-4-8");
});

test("a screen with its own default leaves Agent default out", () => {
  const rows = modelPickerRows(catalog, null, "", { includeDefault: false }).rows;
  assert.deepEqual(rows.map((row) => row.id), ["opus", "haiku"]);
});
