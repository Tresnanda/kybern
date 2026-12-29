import assert from "node:assert/strict";
import test from "node:test";
import {
  higherSandboxLimit, parseSandboxMoney, sandboxCostByProject, sandboxCurrencySign, sandboxLimitCardInput, sandboxLimitMeta, sandboxMoney, sandboxMonthlyLimit, sandboxSpendFigure, sandboxSpendText,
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

test("a service opens into its own projects, each with the sandboxes people can name", () => {
  const box = (box_id, project_id, dollars, over = {}) => ({ box_id, service: "boat", project_id, prepared: false, threads: [box_id], awake: false, cost: spend(dollars), ...over });
  const cost = {
    projects: [{ project_id: "web", project_name: "web", cost: spend(9) }, { project_id: "api", project_name: "api", cost: spend(3) }],
    sandboxes: [box("elsewhere", "web", 8, { service: "instabox" }), box("a", "api", 1.5), box("b", "api", 0.8), box("lost", "api", 0.5), box("c", "web", 0.4), box("ahead", "web", 0.6, { prepared: true }), box("old", "gone", 0.1), box("d", "api", 0.2), box("e", "api", 0.1)],
  };
  const titles = { a: "Fix the login", b: "Speed up CI", c: "Tidy", d: "More", e: "Even more", old: "Old" };
  const rows = sandboxCostByProject(cost, "boat", (item) => titles[item.box_id]);
  assert.deepEqual(rows.map((row) => [row.label, sandboxSpendFigure(row.cost)]), [["api", "$3.10"], ["web", "$1.00"], ["Removed project", "$0.10"]]);
  assert.deepEqual(rows[0].sandboxes.map((row) => [row.label, sandboxSpendFigure(row.cost)]), [["Fix the login", "$1.50"], ["Speed up CI", "$0.80"], ["More", "$0.20"], ["2 others", "$0.60"]]);
  assert.deepEqual(rows[1].sandboxes.map((row) => row.label), ["Tidy", "Set up ahead for new threads"]);
});

const card = (spent, over = {}) => ({
  project_id: "p", box_id: "b", service: "boat", service_name: "Boat", price_micros_per_hour: 34_000, currency: "USD",
  status: { limit: usd(20), spent_micros: usd(spent).micros, held_micros: 0, left_micros: 0, at_least: false, reached: true, month_start: "", month_end: "" }, ...over,
});

test("the card says where the month stands, also when only what runs now reaches the limit", () => {
  assert.equal(sandboxLimitMeta(card(20.31)), "Sandboxes have cost about $20.31 this month. Your limit is $20. This one costs about $0.034 an hour.");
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
