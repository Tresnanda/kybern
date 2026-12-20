import assert from "node:assert/strict";
import test from "node:test";
import { estimateText, formatUsd, nameList, processedTokens, turnFooterText } from "../src/state/format.ts";
import { workDuration } from "../src/state/turnRows.ts";

const clock = (date) => `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}`;
const turn = { at: "2026-10-24T00:37:00Z", stopReason: "completed", durationMs: 4_213_000};

test("costs show two decimals, grouped, and nothing for zero or missing", () => {
  assert.equal(formatUsd(70.0823), "$70.08");
  assert.equal(formatUsd(3.185), "$3.19");
  assert.equal(formatUsd(1234.5), "$1,234.50");
  assert.equal(formatUsd(0.004), "<$0.01");
  assert.equal(formatUsd(0), null);
  assert.equal(formatUsd(null), null);
  assert.equal(formatUsd(Number.NaN), null);
});

test("a finished turn reads time · duration, without a cost", () => {
  assert.equal(turnFooterText(turn, clock, workDuration), "00:37 · 1h 10m");
  assert.equal(turnFooterText({ ...turn, durationMs: 223_000 }, clock, workDuration), "00:37 · 3m 43s");
});

test("usage rows: tokens include the cache, and unpriced turns never read $0", () => {
  const usage = { input_tokens: 10, output_tokens: 5, cache_read_tokens: 80, cache_write_tokens: 5 };
  const figures = (priced, unpriced) => ({ turns: 4, tokens: { input: 95, output: 5 }, cost: { model_priced_usd: priced, provider_reported_usd: 0.5, unpriced_turns: unpriced } });
  assert.equal(processedTokens({ turns: 4, usage, cost_usd: 0 }), 100);
  assert.equal(processedTokens({ turns: 4, usage, cost_usd: 0, figures: figures(1, 0) }), 100);
  assert.deepEqual(estimateText({ turns: 4, usage, cost_usd: 0, figures: figures(1.68, 1) }), { text: "$2.18", missing: false, unpriced: 1 });
  assert.deepEqual(estimateText({ turns: 4, usage, cost_usd: 0, figures: { ...figures(0, 4), cost: { model_priced_usd: 0, provider_reported_usd: 0, unpriced_turns: 4 } } }), { text: "Not priced", missing: true, unpriced: 4 });
  // Every turn has an unpriced part, but the row has dollars: it shows them.
  assert.deepEqual(estimateText({ turns: 4, usage, cost_usd: 0, figures: figures(1, 4) }), { text: "$1.50", missing: false, unpriced: 4 });
});

test("a turn that did not complete says how it ended first", () => {
  assert.equal(turnFooterText({ ...turn, stopReason: "interrupted"}, clock, workDuration), "Stopped · 00:37 · 1h 10m");
  assert.equal(turnFooterText({ ...turn, stopReason: "error", durationMs: 0}, clock, workDuration), "Failed · 00:37");
  assert.equal(turnFooterText({ ...turn, stopReason: "max_turns", durationMs: null }, clock, workDuration), "Turn limit reached · 00:37");
});

test("a bad timestamp drops the time instead of printing Invalid Date", () => {
  assert.equal(turnFooterText({ ...turn, at: "nope" }, clock, workDuration), "1h 10m");
});

test("name lists stay short and whole", () => {
  assert.equal(nameList([]), "");
  assert.equal(nameList(["Ann"]), "Ann");
  assert.equal(nameList(["Ann", "Bo"]), "Ann and Bo");
  assert.equal(nameList(["Ann", "Bo", "Ann", "Cy"]), "Ann, Bo and Cy");
  assert.equal(nameList(["Ann", "Bo", "Cy", "Di"]), "Ann, Bo and 2 others");
});
