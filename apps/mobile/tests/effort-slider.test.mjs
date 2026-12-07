import assert from "node:assert/strict";
import test from "node:test";
import { effortSteps, nearestStep, projectedStep, sliderIndex, stepPosition } from "../src/features/effortSliderModel.ts";

const span = 300; // five steps, 75 pt apart

test("one detent per supported effort, evenly spaced", () => {
  assert.deepEqual(effortSteps(["low", "medium", "", "high", "medium", null]), ["low", "medium", "high"]);
  assert.equal(stepPosition(0, 5, span), 0);
  assert.equal(stepPosition(2, 5, span), 150);
  assert.equal(stepPosition(9, 5, span), 300, "clamped to the last step");
  assert.equal(stepPosition(0, 1, span), 0);
});

test("a slow release lands on the nearest detent", () => {
  assert.equal(nearestStep(110, 5, span), 1);
  assert.equal(nearestStep(115, 5, span), 2);
  assert.equal(projectedStep(110, 0, 5, span), 1);
  assert.equal(projectedStep(-40, 0, 5, span), 0);
});

test("a flick carries on along its velocity, but not past the ends", () => {
  // From step 1 (75 pt), a 600 pt/s flick projects about 59 pt further: step 2.
  assert.equal(projectedStep(75, 600, 5, span), 2);
  // A harder flick skips a detent.
  assert.equal(projectedStep(75, 1500, 5, span), 3);
  // Backwards.
  assert.equal(projectedStep(225, -700, 5, span), 2);
  assert.equal(projectedStep(280, 5000, 5, span), 4);
  assert.equal(projectedStep(20, -5000, 5, span), 0);
});

test("the thumb shows the chosen effort, else the model's default", () => {
  const steps = ["low", "medium", "high", "xhigh"];
  assert.deepEqual(sliderIndex(steps, "high", "medium"), { index: 2, isDefault: false });
  assert.deepEqual(sliderIndex(steps, "", "medium"), { index: 1, isDefault: true });
  assert.deepEqual(sliderIndex(steps, "", null), { index: 1, isDefault: true }, "the middle when the default is unknown");
  assert.deepEqual(sliderIndex(steps, "gone", "xhigh"), { index: 3, isDefault: true });
});
