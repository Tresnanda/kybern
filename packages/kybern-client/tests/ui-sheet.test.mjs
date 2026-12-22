// The sheet a composed answer stands on: which blocks take one, and where its hairlines go. Both apps draw from these.
import assert from "node:assert/strict";
import test from "node:test";
import { UI_ICONS } from "../src/ui/catalog.ts";
import { uiIconHue, uiSeriesStep } from "../src/ui/hues.ts";
import { uiIsPlainCard, uiOpensWithTitle, uiSheetLines } from "../src/ui/sheet.ts";

let id = 0;
const text = (value) => ({ kind: "text", id: `${++id}`, text: value });
const el = (type, props = {}, ...children) => ({ kind: "element", id: `${++id}`, type, props, children });
const lines = (...nodes) => uiSheetLines(nodes.map((node) => ({ first: node, last: node }))).map((line) => (line ? "|" : ".")).join("");

test("a block that opens with a title takes a sheet, also through its wrappers", () => {
  const title = el("Heading", { level: 1 }, text("Q4"));
  assert.equal(uiOpensWithTitle([text("\n"), title]), true);
  assert.equal(uiOpensWithTitle([el("Stack", {}, el("Stack", { direction: "row" }, title, el("Badge")))]), true);
  assert.equal(uiOpensWithTitle([el("Chart")]), false);
  assert.equal(uiOpensWithTitle([el("Card", {}, title)]), false);
  assert.equal(uiOpensWithTitle([]), false);
});

test("hairlines part sections, never a title from its own words or a section from its remark", () => {
  const title = () => el("Heading"), h2 = () => el("Heading", { level: 2 }), card = (props = {}) => el("Card", props);
  const strip = () => el("Grid", {}, el("Stat"), el("Stat")), muted = () => el("Text", { muted: true }), facts = () => el("Stack", { direction: "row" }, el("Badge"));
  assert.equal(lines(title(), muted(), facts(), strip(), card(), card()), "...|||");
  assert.equal(lines(title(), el("Table"), h2(), el("List")), "..|.");
  assert.equal(lines(title(), h2(), card()), "...");
  assert.equal(lines(title(), card(), muted()), ".|.");
  // Things on the page keep their own edge.
  assert.equal(lines(title(), el("Callout"), card({ tone: "warning" }), el("Grid", {}, card({ onClick: { $handler: "a" } }), card({ onClick: { $handler: "b" } }))), "....");
});

test("a card is plain until it can be pressed, is selected or takes a wash", () => {
  assert.equal(uiIsPlainCard(el("Card", { tone: "neutral" })), true);
  assert.equal(uiIsPlainCard(el("Card", { tone: "warning", icon: "shield" })), true);
  assert.equal(uiIsPlainCard(el("Card", { tone: "warning" })), false);
  assert.equal(uiIsPlainCard(el("Card", { selected: true })), false);
});

test("icons that mean a status carry its colour", () => {
  assert.deepEqual(["check", "warning", "error", "info", "pullRequest", "arrow-right"].map(uiIconHue), ["green", "amber", "red", "blue", "violet", undefined]);
  assert.ok(UI_ICONS.filter((name) => uiIconHue(name)).length > UI_ICONS.length / 2);
});

test("up to three series are steps of one hue", () => {
  for (const variant of ["light", "dark"]) for (const count of [1, 2, 3]) assert.equal(new Set(Array.from({ length: count }, (_, i) => uiSeriesStep(variant, i, count))).size, count);
  assert.equal(uiSeriesStep("light", 0, 4), undefined);
});
