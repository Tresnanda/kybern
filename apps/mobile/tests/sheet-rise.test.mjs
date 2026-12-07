import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
const reanimated = `export const ReduceMotion = { System: "system", Never: "never" };
  const curve = () => (t) => t;
  export const Easing = { bezier: curve, out: (f) => f, in: (f) => f, inOut: (f) => f, cubic: (t) => t, linear: (t) => t, quad: (t) => t, exp: (t) => t };
  export const cubicBezier = curve;`;
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "react-native-reanimated") return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(reanimated)}` };
  return next(specifier, context);
} });
const { sheetRise, SHEET, ENERGY_PT_S } = await import("../src/components/liquid/motion.ts");

test("a sheet opened by a tap rises without recoil; a flick's energy still recoils", () => {
  // Opened from a button: no finger behind it, so it lands at its height without first rising past it.
  assert.equal(sheetRise(true, 0).dampingRatio, 1);
  assert.equal(sheetRise(true, ENERGY_PT_S).dampingRatio, 1);
  assert.equal(sheetRise(true, 0).duration, SHEET.duration);
  // A release with energy behind it keeps the sheet's recoil.
  assert.equal(sheetRise(true, -900).dampingRatio, SHEET.dampingRatio);
  assert.ok(SHEET.dampingRatio < 1);
  // Closing is unchanged (the caller clamps its overshoot).
  assert.equal(sheetRise(false, 0), SHEET);
});
