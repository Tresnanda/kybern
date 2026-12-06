import assert from "node:assert/strict";
import test from "node:test";
import { DIM, PARALLAX, coveredBy, pagePose, pushFrame } from "../src/navigation/pushFrame.ts";

const W = 400;

test("a pushed page slides in from the right edge and veils the page under it", () => {
  assert.deepEqual(pushFrame(W, 0, 0, false), { x: W, opacity: 1, dim: 0 });
  assert.deepEqual(pushFrame(W, 1, 0, false), { x: 0, opacity: 1, dim: DIM });
});

test("the page under a push drifts 30 % left", () => {
  assert.equal(pushFrame(W, 1, 1, false).x, -W * PARALLAX);
  assert.equal(pushFrame(W, 1, 0.5, false).x, (-W * PARALLAX) / 2);
});

test("a page under a sheet (no push above) stays put", () => {
  assert.equal(pushFrame(W, 1, 0, false).x, 0);
});

test("Reduce Motion fades in place and never moves the page under it", () => {
  assert.deepEqual(pushFrame(W, 0.25, 1, true), { x: 0, opacity: 0.25, dim: 0 });
});

// The page under a push, through every way the push can leave. `pagePose`
// must write the resting pose (x 0, no veil) whenever nothing covers the page.
const HOME = { progress: 1, entering: 0 }; // the root: no meta, never a push
const PAGE = { progress: 1, entering: 0, meta: { push: true } };
const push = (progress, extra = {}) => ({
  progress,
  entering: 0,
  closing: 0,
  ...extra,
  meta: { push: true, ...extra.meta },
});
const REST = { x: 0, opacity: 1, dim: 0 };

test("Home covered by a push drifts left while the push is on top", () => {
  assert.equal(pagePose(W, HOME, push(1), false).x, -W * PARALLAX);
  assert.equal(pagePose(W, HOME, push(0.5, { entering: 1 }), false).x, (-W * PARALLAX) / 2);
});

test("Home never moves by its own progress and never draws a veil", () => {
  assert.deepEqual(pagePose(W, { progress: 0, entering: 0 }, undefined, false), REST);
});

test("a pop that removed the push (system back, router.back, dismissTo): no next, at rest", () => {
  assert.deepEqual(pagePose(W, HOME, undefined, false), REST);
  assert.equal(pagePose(W, PAGE, undefined, false).x, 0);
});

test("a stale next still at progress 1 never strands the focused page", () => {
  assert.deepEqual(pagePose(W, HOME, push(1), true), REST);
  assert.equal(pagePose(W, PAGE, push(1, { entering: 1, meta: { instant: true } }), true).x, 0);
  assert.equal(coveredBy(push(1), true), 0);
});

test("a push that finished closing no longer covers the page", () => {
  assert.equal(coveredBy(push(0, { closing: 1 }), false), 0);
  assert.equal(coveredBy(push(0.4, { closing: 1 }), false), 0.4);
});

test("an interrupted push (pop mid-push) follows the push's progress back to rest", () => {
  // The push reached 60 %, then back reversed it: closing from 0.6 down to 0.
  for (const p of [0.6, 0.3, 0]) {
    assert.equal(coveredBy(push(p, { closing: 1 }), false), p);
  }
  assert.deepEqual(pagePose(W, HOME, push(0, { closing: 1 }), false), REST);
});

test("a cancelled edge swipe returns the page under to the covered pose", () => {
  // The finger dragged the push to 0.7, then the swipe snapped back to 1.
  assert.equal(pagePose(W, HOME, push(0.7), false).x, -W * PARALLAX * 0.7);
  assert.equal(pagePose(W, HOME, push(1), false).x, -W * PARALLAX);
});

test("a replace shows the new thread in place: the page under stays covered", () => {
  const swapped = push(0, { entering: 1, meta: { instant: true } });
  assert.equal(coveredBy(swapped, false), 1);
  assert.deepEqual(pagePose(W, { ...PAGE, entering: 1, meta: { push: true, instant: true }, progress: 0 }, undefined, true), {
    x: 0,
    opacity: 1,
    dim: DIM,
  });
});

test("a sheet or a Reduce Motion fade on top never moves the page under it", () => {
  assert.equal(coveredBy({ progress: 1, entering: 0 }, false), 0);
  assert.equal(coveredBy(push(1, { meta: { reduced: true } }), false), 0);
  assert.equal(coveredBy(push(0.5, { entering: 1, meta: { fadeIn: true } }), false), 0);
});

test("the page on top still slides in by its own progress", () => {
  assert.deepEqual(pagePose(W, { ...PAGE, progress: 0.25, entering: 1 }, undefined, true), {
    x: W * 0.75,
    opacity: 1,
    dim: DIM * 0.25,
  });
});

// The worklets Babel plugin turns a worklet function declaration into a `const`,
// so a worklet that calls one declared further down captures `undefined`. The
// library swallows the throw and the Android pushes stop moving with no error.
test("worklet helpers are declared before the worklets that call them", async () => {
  const { readFile } = await import("node:fs/promises");
  for (const file of ["../src/navigation/AndroidStack.tsx", "../src/navigation/pushFrame.ts"]) {
    const source = await readFile(new URL(file, import.meta.url), "utf8");
    const declared = /function (\w+)\([^)]*\)[^{]*\{\s*"worklet";/g;
    for (const [, name] of source.matchAll(declared)) {
      const declaration = source.indexOf(`function ${name}(`);
      const firstCall = source.search(new RegExp(`(?<!function )\\b${name}\\(`));
      assert.ok(firstCall === -1 || firstCall > declaration, `${file}: ${name} is called before it is declared`);
    }
  }
});
