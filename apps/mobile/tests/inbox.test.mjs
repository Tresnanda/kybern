import assert from "node:assert/strict";
import test from "node:test";
import { inboxEmpty, inboxItems, inboxOrder, rowStatus, STATUS_LABEL } from "../src/features/inboxModel.ts";

const thread = (id, extra = {}) => ({
  id,
  project_id: "p",
  title: id,
  status: "idle",
  pinned: false,
  last_seq: 1,
  provider: { kind: "codex" },
  updated_at: "2026-12-01T00:00:00Z",
  ...extra,
});
const base = { children: [], expanded: {}, flat: false, pages: { recent: 0, flat: 0 }, omitted: 0, now: Date.parse("2026-12-06T00:00:00Z") };
const keys = (items) => items.map((i) => (i.kind === "row" ? (i.slim ? `${i.key}~` : i.key) : i.kind === "header" ? `[${i.shelf} ${i.count}]` : `+${i.remaining}`));
const running = (t) => t.status === "running" || t.status === "awaiting-approval";

test("shelves run Pinned, Running, Needs you (most urgent first), then Recent", () => {
  const threads = [
    thread("pin", { pinned: true }),
    thread("seen"),
    thread("done"),
    thread("runs", { status: "running" }),
    thread("broke", { status: "failed" }),
    thread("asks", { status: "awaiting-approval" }),
    thread("question", { status: "awaiting-approval" }),
    thread("old", { older_at: "2026-11-01T00:00:00Z" }),
  ];
  const signals = { unread: { done: true }, pending: { asks: { own: "approval" }, question: { own: "question" } } };
  const items = inboxItems({ ...base, threads, signals, isWorking: running });
  assert.deepEqual(keys(items), ["[pinned 1]", "pin", "[running 1]", "runs", "[attention 4]", "asks", "question", "broke", "done", "[recent 2]", "seen", "old~"]);
  assert.equal(items[0].first, true);
  // Home's "Pick up a thread" takes the same order.
  assert.deepEqual(inboxOrder(threads, signals, running).slice(0, 3).map((t) => t.id), ["pin", "runs", "asks"]);
});

test("a row's status label follows T3's order: approval, input, working, failed, unread", () => {
  const label = (t, signals = {}, working = false) => STATUS_LABEL[rowStatus(t, signals, working)] ?? null;
  assert.equal(label(thread("a", { status: "awaiting-approval" }), { pending: { a: { own: "approval" } } }, true), "Approval");
  assert.equal(label(thread("q", { status: "awaiting-approval" }), { pending: { q: { own: "question" } } }, true), "Needs input");
  assert.equal(label(thread("w", { status: "running" }), {}, true), "Working");
  assert.equal(label(thread("f", { status: "failed", last_seq: 3 })), "Failed");
  assert.equal(label(thread("f", { status: "failed", last_seq: 3 }), { attentionDismissals: { f: 3 } }), null, "a dismissed failure shows the time");
  assert.equal(label(thread("d"), { unread: { d: true } }), "Done");
  assert.equal(label(thread("x")), null);
});

test("with nothing to shelve, Recent has no heading; its rows turn slim after the first eight", () => {
  const threads = Array.from({ length: 10 }, (_, n) => thread(`t${n}`));
  const items = inboxItems({ ...base, threads, signals: {}, isWorking: () => false });
  assert.equal(items.some((i) => i.kind === "header"), false);
  assert.deepEqual(items.filter((i) => i.slim).map((i) => i.key), ["t8", "t9"]);
});

test("Recent pages in twenties then twenty-fives, then the computers' unlisted threads load", () => {
  const threads = Array.from({ length: 22 }, (_, n) => thread(`t${n}`));
  const items = inboxItems({ ...base, threads, signals: {}, isWorking: () => false, omitted: 40 });
  const more = items.at(-1);
  assert.equal(items.filter((i) => i.kind === "row").length, 20);
  assert.deepEqual([more.remaining, more.next, more.load], [42, 25, false]);
  const all = inboxItems({ ...base, threads, signals: {}, isWorking: () => false, omitted: 40, pages: { recent: 1, flat: 0 } });
  assert.deepEqual([all.at(-1).remaining, all.at(-1).load], [40, true]);
  // The selected thread is never paged away.
  const selected = inboxItems({ ...base, threads, signals: {}, isWorking: () => false, activeId: "t21" });
  assert.equal(selected.filter((i) => i.kind === "row").at(-1).key, "t21");
});

test("a pager only follows a group with rows", () => {
  // "To review only" with nothing in it, while the computers still hold unlisted threads: no lone "Show 25 more".
  assert.deepEqual(inboxItems({ ...base, threads: [], signals: {}, isWorking: () => false, omitted: 40 }), []);
  assert.deepEqual(inboxItems({ ...base, threads: [], signals: {}, isWorking: () => false, flat: true }), []);
});

test("an empty inbox names its filter and the way out", () => {
  const none = { show: null, query: "", archived: false, omitted: 0 };
  const review = inboxEmpty({ ...none, show: "review", omitted: 40 });
  assert.equal(review.title, "Nothing to review");
  assert.equal(review.detail, "Finished threads you haven't opened yet show up here.");
  assert.deepEqual(review.action, { kind: "clear", title: "Show all threads" });
  assert.equal(inboxEmpty({ ...none, show: "needs", project: "kybern" }).title, "Nothing needs you in kybern");
  assert.equal(inboxEmpty({ ...none, show: "running" }).title, "No agents are working");
  // A search speaks first and only clears itself.
  assert.deepEqual(inboxEmpty({ ...none, show: "review", query: " login " }).action, { kind: "search", title: "Clear search" });
  assert.equal(inboxEmpty({ ...none, query: "login" }).title, "No results for “login”");
  // Nothing listed but older threads on the computers: offer them rather than a pager.
  assert.equal(inboxEmpty({ ...none, project: "site", omitted: 12 }).action.kind, "older");
  assert.deepEqual(inboxEmpty({ ...none, project: "site" }).action, { kind: "clear", title: "Show all threads" });
  assert.equal(inboxEmpty({ ...none, archived: true }).action, null);
  assert.equal(inboxEmpty(none).title, "No threads yet");
  assert.equal(inboxEmpty(none).action, null);
});
