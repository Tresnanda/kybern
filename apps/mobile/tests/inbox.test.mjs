import assert from "node:assert/strict";
import test from "node:test";
import { inboxItems } from "../src/features/inboxModel.ts";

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
const base = { children: [], expanded: {}, flat: false, open: { working: false, older: true }, pages: { older: 0, flat: 0 }, omitted: 0, now: Date.parse("2026-12-06T00:00:00Z") };
const keys = (items) => items.map((i) => (i.kind === "row" ? i.key : i.kind === "header" ? `[${i.shelf}${i.open === false ? " closed" : ""}]` : `+${i.remaining}`));

test("the inbox shelves threads, and one that needs the reader never folds away", () => {
  const threads = [
    thread("pin", { pinned: true }),
    thread("asks", { status: "awaiting-approval" }),
    thread("runs", { status: "running" }),
    thread("fresh"),
    thread("old", { older_at: "2026-11-01T00:00:00Z" }),
    thread("old-unread", { older_at: "2026-11-01T00:00:00Z" }),
  ];
  const items = inboxItems({
    ...base,
    threads,
    signals: { unread: { "old-unread": true } },
    isWorking: (t) => t.status === "running" || t.status === "awaiting-approval",
  });
  assert.deepEqual(keys(items), ["[pinned]", "pin", "asks", "fresh", "old-unread", "[working closed]", "[older]", "old"]);
  assert.equal(items.find((i) => i.key === "old").slim, true);
});

test("older pages in tens then twenty-fives, then the computers' unlisted threads load", () => {
  const threads = Array.from({ length: 12 }, (_, n) => thread(`t${n}`, { older_at: "2026-11-01T00:00:00Z" }));
  const items = inboxItems({ ...base, threads, signals: {}, isWorking: () => false, omitted: 40 });
  const more = items.at(-1);
  assert.equal(items.filter((i) => i.kind === "row").length, 10);
  assert.deepEqual([more.remaining, more.next, more.load], [42, 25, false]);
  const all = inboxItems({ ...base, threads, signals: {}, isWorking: () => false, omitted: 40, pages: { older: 1, flat: 0 } });
  assert.deepEqual([all.at(-1).remaining, all.at(-1).load], [40, true]);
});
