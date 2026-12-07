import assert from "node:assert/strict";
import test from "node:test";
const { rowInk, OFFLINE_ROW_OPACITY } = await import("../src/features/threadRowInk.ts");

test("only an offline machine dims a row", () => {
  const online = rowInk({ offline: false });
  assert.equal(online.opacity, 1);
  assert.equal(online.markOpacity, 1, "the agent mark is never faded");
  assert.equal(online.titleTone, undefined, "the title keeps the row title's ink");
  const offline = rowInk({ offline: true });
  assert.equal(offline.opacity, OFFLINE_ROW_OPACITY);
  assert.ok(offline.opacity < 1);
  assert.equal(offline.markOpacity, 1, "the row's own opacity dims the mark once, not twice");
});
