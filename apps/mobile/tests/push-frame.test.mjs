import assert from "node:assert/strict";
import test from "node:test";
import { DIM, PARALLAX, pushFrame } from "../src/navigation/pushFrame.ts";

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
