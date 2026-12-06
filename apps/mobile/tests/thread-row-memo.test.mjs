import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
registerHooks({ resolve(specifier, context, next) {
  const url = specifier.startsWith(".") && context.parentURL ? new URL(specifier, context.parentURL) : null;
  if (url?.protocol === "file:" && !/\.[a-z]+$/i.test(url.pathname) && existsSync(fileURLToPath(url) + ".ts")) return { shortCircuit: true, url: url.href + ".ts" };
  return next(specifier, context);
} });
const { sameThreadRow } = await import("../src/features/threadRowMemo.ts");

const working = (thread, activity) => thread.status === "running" || activity.some((a) => a.thread_id === thread.id && a.active_agents > 0);
const thread = (i, extra = {}) => ({ id: `t${i}`, project_id: `p${i % 3}`, machine: i % 2 ? "vps" : "mac", title: `Thread ${i}`, status: "idle", ...extra });

/** What a screen builds on every list change: fresh closures over the lists, as `library.tsx` does. */
function context(lists) {
  return {
    variant: "list",
    projectName: (id) => lists.projects.find((p) => p.id === id)?.name ?? "Free chat",
    machine: (id) => {
      const t = lists.threads.find((x) => x.id === id);
      return t && { machineId: t.machine, name: t.machine, glyph: {}, showGlyph: true, offline: lists.offline.has(t.machine) };
    },
    activity: lists.activity,
  };
}
const props = (lists) => {
  const ctx = context(lists);
  return lists.threads.map((t) => ({ row: { thread: t, depth: 0, childCount: 0, open: false, child: false }, ctx }));
};
const renders = (before, after) => after.filter((p, i) => !sameThreadRow(before[i], p, working)).length;

test("one thread changing re-renders one row, not every mounted row", () => {
  const projects = [{ id: "p0", name: "kybern" }, { id: "p1", name: "site" }, { id: "p2", name: "docs" }];
  const threads = Array.from({ length: 30 }, (_, i) => thread(i));
  const base = { projects, threads, activity: [], offline: new Set() };
  const first = props(base);
  // A fresh context with the same content: nothing to draw again.
  assert.equal(renders(first, props({ ...base })), 0);
  // Thread 4's title changed: its object is new, the rest keep theirs (`applyThreadList`).
  const renamed = { ...base, threads: threads.map((t, i) => (i === 4 ? { ...t, title: "Renamed" } : t)) };
  assert.equal(renders(first, props(renamed)), 1);
  // An agent starts on thread 7: only its row shows the working dot.
  assert.equal(renders(first, props({ ...base, activity: [{ thread_id: "t7", active_agents: 1 }] })), 1);
  // A project is renamed: its rows, not the others.
  const named = { ...base, projects: projects.map((p) => (p.id === "p1" ? { ...p, name: "website" } : p)) };
  assert.equal(renders(first, props(named)), 10);
  // A machine goes offline: its rows grey out, the other machine's stay.
  assert.equal(renders(first, props({ ...base, offline: new Set(["vps"]) })), 15);
});

test("selection redraws the row that gains or loses it, and a different row shape always redraws", () => {
  const base = { projects: [], threads: Array.from({ length: 5 }, (_, i) => thread(i)), activity: [], offline: new Set() };
  const before = props(base).map((p) => ({ ...p, ctx: { ...p.ctx, activeId: "t1" } }));
  const after = props(base).map((p) => ({ ...p, ctx: { ...p.ctx, activeId: "t3" } }));
  assert.equal(renders(before, after), 2);
  const slim = props(base).map((p) => ({ ...p, slim: true }));
  assert.equal(renders(props(base), slim), 5);
  const opened = props(base).map((p) => ({ ...p, row: { ...p.row, open: true } }));
  assert.equal(renders(props(base), opened), 5);
});
