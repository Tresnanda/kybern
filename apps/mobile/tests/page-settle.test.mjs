import assert from "node:assert/strict";
import test from "node:test";

const { firstScreenRows, listWindow, nextSettled, openLanded } = await import("../src/navigation/pageSettle.ts");

test("a push settles when it lands in place, not while it slides or leaves", () => {
  assert.equal(openLanded({ progress: 0, closing: 0 }), false);
  assert.equal(openLanded({ progress: 0.6, closing: 0 }), false);
  assert.equal(openLanded({ progress: 1, closing: 0 }), true);
  // A spring may pass 1 by a hair.
  assert.equal(openLanded({ progress: 1.0004, closing: 0 }), true);
  // Back pressed mid-slide: the page is leaving, never settled.
  assert.equal(openLanded({ progress: 1, closing: 1 }), false);
});

test("settling is one-way: a back swipe dragging a landed page does not defer its work again", () => {
  const frames = [
    { progress: 0.2, closing: 0 },
    { progress: 0.9, closing: 0 },
    { progress: 1, closing: 0 },
    { progress: 0.7, closing: 0 },
    { progress: 0.3, closing: 1 },
  ];
  const seen = [];
  let settled = false;
  for (const frame of frames) seen.push((settled = nextSettled(settled, frame)));
  assert.deepEqual(seen, [false, false, true, true, true]);
});

test("the first frame draws what fits under the chrome, plus one partly visible row", () => {
  // A 915 pt phone with the inbox's 190 pt of chrome and 60 pt rows: 13 rows show, the 14th peeks.
  assert.equal(firstScreenRows({ viewportHeight: 915, chromeHeight: 190, rowHeight: 60 }), 14);
  // A small phone.
  assert.equal(firstScreenRows({ viewportHeight: 640, chromeHeight: 190, rowHeight: 60 }), 9);
  // A tall tablet window stays capped; a zero height (before layout) draws the minimum.
  assert.equal(firstScreenRows({ viewportHeight: 1400, chromeHeight: 190, rowHeight: 60 }), 20);
  assert.equal(firstScreenRows({ viewportHeight: 0, chromeHeight: 190, rowHeight: 60 }), 4);
  assert.equal(firstScreenRows({ viewportHeight: 150, chromeHeight: 190, rowHeight: 60 }), 4);
});

test("the list keeps one viewport while sliding and its full window once landed", () => {
  assert.equal(listWindow(false, 11), 1);
  assert.equal(listWindow(true, 11), 11);
});
