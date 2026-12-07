import assert from "node:assert/strict";
import test from "node:test";
import {
  RETARGET_REST,
  isRetargetStep,
  retargetSettled,
  retargetShown,
  stepRetarget,
  sendTravel,
  sendProgress,
  sendEndpointOffset,
} from "../src/components/liquid/sendGeometry.ts";

const from = { x: 36, y: 460 };
const to = { x: 350, y: 360 };
function position(p, keyboard, targetY) {
  const path = sendTravel(p);
  const offset = sendEndpointOffset(p, -300, keyboard, 0, targetY);
  return {
    x: from.x + (to.x - from.x) * path.x + offset.x,
    y: from.y + (to.y - from.y) * path.y + offset.y,
  };
}

test("departure leads right while both axes keep travelling into the final approach", () => {
  const early = sendTravel(0.1);
  const middle = sendTravel(0.5);
  const late = sendTravel(0.9);
  assert.ok(early.x >= 0.1 && early.y < 0.005);
  assert.ok(middle.x >= 0.5 && middle.x <= 0.6 && middle.y < 0.15);
  assert.ok(late.x >= 0.9 && late.x < 0.95 && late.y < 0.75);
  assert.deepEqual(sendTravel(0), { x: 0, y: 0 });
  assert.deepEqual(sendTravel(1), { x: 1, y: 1 });
});

test("keyboard descent translates the curve without turning it into an upward-first arc", () => {
  for (let frame = 0; frame <= 20; frame++) {
    const p = frame / 20;
    const descent = p * 300;
    const moving = position(p, -300 + descent, descent);
    const stationary = position(p, -300, 0);
    assert.ok(Math.abs(moving.y - descent - stationary.y) < 0.001);
    assert.equal(moving.x, stationary.x);
  }
});

test("a fast timing curve cannot land ahead of a slower native keyboard", () => {
  assert.equal(sendProgress(0.5, -300, -300), 0);
  assert.ok(sendProgress(0.7, -300, -297) > 0);
  assert.equal(sendProgress(1, -300, -225), 0.25);
  assert.equal(sendProgress(1, -300, -150), 0.5);
  assert.equal(sendProgress(1, -300, 0), 1);
});

test("the whole send begins during dismissal and follows the rightward leg before rising", () => {
  const p = sendProgress(0.6, -300, -240);
  const moving = position(p, -240, 60);
  // Already travelling while 80% of the keyboard remains visible.
  assert.ok(moving.x - from.x > 60);
  // Relative to the descending composer, less than 2 dp of the rise has happened.
  const rise = from.y + 60 - moving.y;
  assert.ok(rise > 0 && rise < 2);
  assert.deepEqual(position(sendProgress(1, -300, 0), 0, 300), {
    x: 350,
    y: 660,
  });
});

test("closed-keyboard sends use timing normally and all progress is bounded", () => {
  assert.equal(sendProgress(0.4, 0, 0), 0.4);
  assert.equal(sendProgress(1, 0, 0), 1);
  assert.equal(sendProgress(-1, 0, 0), 0);
  assert.equal(sendProgress(2, -300, 0), 1);
  assert.deepEqual(sendTravel(-1), { x: 0, y: 0 });
  assert.deepEqual(sendTravel(2), { x: 1, y: 1 });
});

test("landing follows actual destination displacement, including independent list movement", () => {
  assert.deepEqual(sendEndpointOffset(1, -300, -120, 20, 85), { x: 20, y: 85 });
  assert.deepEqual(sendEndpointOffset(1, -300, 0, 20, -190), {
    x: 20,
    y: -190,
  });
});

test("both axes retain visible travel near landing with and without keyboard dismissal", () => {
  for (const keyboardAtSend of [0, -300]) {
    const frames = [0.8, 0.9, 0.95, 0.99, 1].map((t) => {
      const keyboardNow = keyboardAtSend * (1 - t);
      return sendTravel(sendProgress(t, keyboardAtSend, keyboardNow));
    });
    for (let i = 0; i < frames.length - 1; i++) {
      const here = frames[i];
      const next = frames[i + 1];
      assert.ok(here.x < 1 && here.y < 1);
      assert.ok(next.x > here.x && next.y > here.y);
      // X must not have a visually finished plateau while Y is still rising.
      assert.ok(1 - here.x >= (1 - here.y) / 4 - 1e-10);
    }
    assert.deepEqual(frames.at(-1), { x: 1, y: 1 });
  }
});

test("the curved path eases X and turns upward continuously without an early horizontal stop", () => {
  const step = 0.001;
  const velocity = (p) => {
    const a = sendTravel(p);
    const b = sendTravel(p + step);
    return { x: (b.x - a.x) / step, y: (b.y - a.y) / step };
  };
  const start = velocity(0);
  const middle = velocity(0.5);
  const end = velocity(0.999);
  assert.ok(start.x > middle.x && middle.x > end.x);
  assert.ok(start.y < middle.y && middle.y < end.y);
  assert.ok(end.x > 0.7); // Both axes remain active all the way to arrival.
  let previous = start;
  for (let i = 1; i < 999; i++) {
    const next = velocity(i * step);
    assert.ok(next.x > 0 && next.y > 0);
    assert.ok(next.x <= previous.x && next.y >= previous.y);
    assert.ok(Math.abs(next.x - previous.x) < 0.01);
    assert.ok(Math.abs(next.y - previous.y) < 0.01);
    previous = next;
  }
});

// The flight's landing spot can move while the message is in the air.
function follow(path, dt) {
  let state = RETARGET_REST;
  return path.map((raw) => {
    state = stepRetarget(state, raw, dt);
    return { shown: retargetShown(state), state };
  });
}

test("steady movement of the landing spot is followed exactly, at any frame rate", () => {
  for (const dt of [8.3, 16.7, 33.3]) {
    // An eased close: small first steps, faster in the middle, settling.
    const path = Array.from({ length: 30 }, (_, i) => 300 * (1 - Math.cos((Math.PI * i) / 29)) / 2);
    const frames = follow(path, dt);
    frames.forEach((frame, i) => assert.ok(Math.abs(frame.shown - path[i]) < 1e-9, `frame ${i} at ${dt} ms`));
  }
});

test("a step in the landing spot glides over without a jump, overshoot or bounce", () => {
  for (const dt of [8.3, 16.7, 33.3]) {
    const path = [0, 0, 36, ...Array(80).fill(36)];
    const shown = follow(path, dt).map((frame) => frame.shown);
    assert.ok(shown[2] < 36 * 0.25, `the frame of the step shows almost none of it (${shown[2]} at ${dt} ms)`);
    for (let i = 1; i < shown.length; i++) {
      assert.ok(shown[i] >= shown[i - 1] - 1e-9, "one direction");
      assert.ok(shown[i] <= 36 + 1e-9, "no overshoot");
    }
    // About a quarter second whatever the frame rate.
    const settledAt = shown.findIndex((value) => Math.abs(value - 36) < 0.5) * dt;
    assert.ok(settledAt > 150 && settledAt < 450, `settles in ${settledAt} ms at ${dt} ms frames`);
  }
});

test("a step during steady movement keeps the motion and glides only the step", () => {
  const scroll = Array.from({ length: 20 }, (_, i) => i * 4);
  const path = [...scroll, ...scroll.map((value) => value + 80 + 100)];
  const frames = follow(path, 16.7);
  const shown = frames.map((frame) => frame.shown);
  for (let i = 1; i < shown.length; i++) {
    assert.ok(shown[i] - shown[i - 1] < 20, `no jump at frame ${i}`);
    assert.ok(shown[i] > shown[i - 1], `the scroll keeps moving at frame ${i}`);
  }
  assert.equal(retargetSettled(frames[22].state), false, "the step is still being carried just after it");
  assert.equal(retargetSettled(frames.at(-1).state), true);
  assert.ok(Math.abs(shown.at(-1) - path.at(-1)) < 0.5, "and ends on the row");
});

test("only a sudden change counts as a step", () => {
  assert.equal(isRetargetStep(10, 0), false, "small");
  assert.equal(isRetargetStep(36, 0), true, "a row inserted above");
  assert.equal(isRetargetStep(24, 20), false, "a fast but steady scroll");
  assert.equal(isRetargetStep(-140, 2), true, "a clamp upwards");
});
