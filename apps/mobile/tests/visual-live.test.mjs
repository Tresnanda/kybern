// Inline visuals: at most four live, the most visible first, a pinned one always; frames fit the page up to the cap.
import assert from "node:assert/strict";
import test from "node:test";
const { chooseLive, inlineFrame, liveSlot, liveCount, MAX_LIVE, SETTLE_MS, INLINE_MAX_HEIGHT } = await import("../src/features/visualLive.ts");

const claims = (entries) => new Map(entries.map(([id, visible, live = false, pinned = false]) => [id, { visible, live, pinned }]));

test("no more than four are live, the most visible ones, and off-screen ones never", () => {
  const chosen = chooseLive(claims([["a", 300], ["b", 20], ["c", 500], ["d", 120], ["e", 90], ["f", 0]]));
  assert.equal(MAX_LIVE, 4);
  assert.deepEqual([...chosen].sort(), ["a", "c", "d", "e"]);
});

test("a live one keeps its place against a newcomer showing about as much, and a pin wins", () => {
  const held = chooseLive(claims([["live", 100, true], ["new", 130]]), 1);
  assert.deepEqual([...held], ["live"]);
  const pinned = chooseLive(claims([["a", 600], ["b", 0, false, true]]), 1);
  assert.deepEqual([...pinned], ["b"]);
});

test("frames fit the page up to the cap; a taller page scrolls inside", () => {
  assert.deepEqual(inlineFrame(320.2), { height: 321, scrolls: false });
  assert.deepEqual(inlineFrame(10), { height: 80, scrolls: false });
  assert.deepEqual(inlineFrame(INLINE_MAX_HEIGHT), { height: INLINE_MAX_HEIGHT, scrolls: false });
  assert.deepEqual(inlineFrame(5000), { height: INLINE_MAX_HEIGHT, scrolls: true });
});

test("a fling past six visuals opens none; settled ones open, at most four", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const decided = () => new Promise((resolve) => queueMicrotask(resolve));
  const live = new Map();
  const slots = [...Array(6)].map((_, i) => liveSlot(`v${i}`, (on) => live.set(`v${i}`, on)));
  for (const slot of slots) slot.update(200);
  await decided();
  t.mock.timers.tick(SETTLE_MS / 2);
  for (const slot of slots) slot.update(0);
  await decided();
  t.mock.timers.tick(SETTLE_MS);
  assert.equal(liveCount(), 0, "nothing opened during the fling");
  slots.forEach((slot, i) => slot.update(100 + i));
  await decided();
  t.mock.timers.tick(SETTLE_MS);
  assert.equal(liveCount(), 4);
  assert.deepEqual([...live].filter(([, on]) => on).map(([id]) => id).sort(), ["v2", "v3", "v4", "v5"]);
  slots[5].update(0);
  await decided();
  assert.equal(live.get("v5"), false, "leaving the screen closes it at once");
  for (const slot of slots) slot.release();
});
