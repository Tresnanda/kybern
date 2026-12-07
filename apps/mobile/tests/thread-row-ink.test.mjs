import assert from "node:assert/strict";
import test from "node:test";
const { rowInk, OFFLINE_ROW_OPACITY } = await import("../src/features/threadRowInk.ts");

test("slim rows are not dimmed; only an offline machine dims a row, and says so", () => {
  for (const slim of [false, true]) {
    const online = rowInk({ slim, offline: false });
    assert.equal(online.opacity, 1, `${slim ? "slim" : "full"} row at full ink`);
    assert.equal(online.markOpacity, 1, "the agent mark is never faded");
    assert.equal(online.titleTone, undefined, "the title keeps the row title's ink");
    assert.equal(online.offlineTrailing, false);
    const offline = rowInk({ slim, offline: true });
    assert.equal(offline.opacity, OFFLINE_ROW_OPACITY);
    assert.ok(offline.opacity < 1);
    assert.equal(offline.markOpacity, 1, "the row's own opacity dims the mark once, not twice");
  }
  // A full row says "Offline" in its meta line; a slim row has none, so its trailing slot says it.
  assert.equal(rowInk({ slim: true, offline: true }).offlineTrailing, true);
  assert.equal(rowInk({ slim: false, offline: true }).offlineTrailing, false);
});
