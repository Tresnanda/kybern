import assert from "node:assert/strict";
import test from "node:test";
import {
  higherSandboxLimit, parseSandboxMoney, sandboxCurrencySign, sandboxLimitCardInput, sandboxLimitMeta, sandboxMoney, sandboxMonthlyLimit, sandboxSpendFigure, sandboxSpendText,
} from "../src/sandboxCost.ts";

const usd = (dollars) => ({ currency: "USD", micros: Math.round(dollars * 1_000_000) });
const spend = (dollars, over = {}) => ({ amounts: [usd(dollars)], at_least: false, running_seconds: 60, ...over });

test("every amount is said as the estimate it is", () => {
  assert.equal(sandboxSpendText(spend(4.2)), "about $4.20");
  assert.equal(sandboxSpendText(spend(4.2, { at_least: true })), "at least $4.20");
  assert.equal(sandboxSpendText(spend(0.001)), "less than $0.01");
  assert.equal(sandboxSpendText({ amounts: [usd(4.2), { currency: "EUR", micros: 1_100_000 }], at_least: false, running_seconds: 1 }), "about $4.20 and €1.10", "never added up");
  assert.equal(sandboxSpendText({ amounts: [], at_least: false, running_seconds: 0 }), null);
  assert.equal(sandboxSpendFigure({ amounts: [], at_least: true, running_seconds: 90 }), "Price unknown");
  assert.equal(sandboxMoney(usd(20), true), "$20");
  assert.equal(sandboxMoney(usd(12.5), true), "$12.50");
});

test("an amount is read the way people type it, and nothing else is", () => {
  for (const [typed, dollars] of [["25", 25], ["$12.50", 12.5], ["12,50", 12.5], ["1,000", 1000], [" 1,000.5 ", 1000.5], [".5", 0.5]]) assert.equal(parseSandboxMoney(typed), dollars * 1_000_000, typed);
  for (const typed of ["", "0", "abc", "-5", "1.2.3", "12.345", "$"]) assert.equal(parseSandboxMoney(typed), null, typed);
  assert.equal(sandboxCurrencySign("USD"), "$");
});

const card = (spent, over = {}) => ({
  project_id: "p", box_id: "b", service: "boat", service_name: "Boat", price_micros_per_hour: 36_000, currency: "USD",
  status: { limit: usd(20), spent_micros: usd(spent).micros, held_micros: 0, left_micros: 0, at_least: false, reached: true, month_start: "", month_end: "" }, ...over,
});

test("the card says where the month stands, also when only what runs now reaches the limit", () => {
  assert.equal(sandboxLimitMeta(card(20.31)), "Sandboxes have cost about $20.31 this month. Your limit is $20. This one costs about $0.036 an hour.");
  assert.equal(sandboxLimitMeta(card(19.2, { price_micros_per_hour: undefined })), "Sandboxes have cost about $19.20 this month, and the ones running now can reach your $20 limit.");
  assert.equal(sandboxLimitCardInput({ tool_name: "kybern_sandbox_limit", input: { service_name: "Boat" } }), null, "a card this version can't read stays a plain one");
});

test("the limit that is offered allows another sandbox", () => {
  const offer = (limit, spent, held = 0) => higherSandboxLimit({ limit: usd(limit), spent_micros: usd(spent).micros, held_micros: usd(held).micros }) / 1_000_000;
  assert.deepEqual([offer(20, 20.31), offer(5, 5), offer(20, 48, 2), offer(100, 100), offer(1, 1)], [25, 10, 60, 120, 5]);
});

test("a saved limit keeps the person's month and is gone without an amount", () => {
  assert.deepEqual(sandboxMonthlyLimit(25_000_000, null, "Asia/Jakarta"), { micros: 25_000_000, currency: "USD", time_zone: "Asia/Jakarta" });
  assert.equal(sandboxMonthlyLimit(0, usd(20)), null);
});
