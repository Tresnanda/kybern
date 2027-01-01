import assert from "node:assert/strict";
import test from "node:test";
import { createTurnRows } from "../src/state/turnRows.ts";
import { createWorkTree, railLines, runKey } from "../src/features/workTreeModel.ts";

const base = { turnId: "turn-1", at: "2026-12-01T00:00:00Z", origin: { kind: "root" } };
const user = { ...base, kind: "user", id: "user", seq: 1, message: { parts: [{ type: "text", text: "Clean up" }] } };
const command = (id, seq, cmd) => ({
  ...base,
  kind: "tool",
  id,
  seq,
  call: { id, name: "Bash", input: { command: cmd } },
  stream: "",
  output: "ok",
  complete: true,
  isError: false,
});
const read = { ...base, kind: "tool", id: "read", seq: 3, call: { id: "read", name: "Read", input: { file_path: "/repo/src/a.ts" } }, stream: "", output: "x", complete: true, isError: false };
const thought = { ...base, kind: "assistant", id: "thought", messageId: "m1", segment: 0, seq: 4, text: "", thinking: "Which worktree?", complete: true };
const narration = { ...base, kind: "assistant", id: "narration", messageId: "m2", segment: 0, seq: 6, text: "Now the branch.", thinking: "", complete: true };
const answer = { ...base, kind: "assistant", id: "answer", messageId: "final", segment: 0, seq: 9, text: "Done.", thinking: "", complete: true };
const end = { ...base, kind: "turn_end", id: "end", seq: 10, terminalMessageId: "final", stopReason: "completed", durationMs: 124000, error: null, costUsd: null, usage: {} };
const blocks = [user, command("c1", 2, "bun test"), read, thought, command("c2", 5, "cargo build"), narration, command("c3", 7, "git worktree remove x"), answer, end];

const rowsFor = (expanded) => {
  const turns = createTurnRows("thread");
  const tree = createWorkTree();
  return tree(turns(blocks, expanded), expanded);
};

test("a settled turn folds into one Worked for row, closed", () => {
  const rows = rowsFor(new Set());
  const worked = rows.find((row) => row.kind === "worked");
  assert.equal(worked.label, "Worked for 2m 4s");
  assert.equal(worked.expanded, false);
  assert.equal(worked.end, true);
  assert.equal(rows.filter((row) => row.kind === "member" || row.kind === "run").length, 0);
});

test("what became of the thread's sandbox stands after the turn, not in its fold", () => {
  const notice = { ...base, kind: "notice", id: "notice", seq: 11, level: "warning", text: "This sandbox no longer exists at Boat.", data: { kind: "sandbox" } };
  const rows = createTurnRows("thread")([...blocks, notice], new Set());
  assert.equal(rows.at(-1).block, notice);
});

test("opened, it lists runs between narration with the shared summary words", () => {
  const rows = rowsFor(new Set(["turn-1"]));
  const tree = rows.filter((row) => row.kind === "run" || row.kind === "member");
  assert.deepEqual(
    tree.map((row) => [row.kind, row.kind === "run" ? row.label : row.part, row.depth, row.last]),
    [
      ["run", "Ran 2 commands · read 1 file", 1, false],
      ["member", "text", 1, false],
      ["run", "Ran git worktree remove x", 1, true],
    ],
  );
  assert.equal(tree.at(-1).end, true);
});

test("reasoning alone is one Thought row, not a run around one", () => {
  const expanded = new Set(["turn-1"]);
  const rows = createWorkTree()(createTurnRows("thread")([user, thought, answer, end], expanded), expanded);
  const tree = rows.filter((row) => row.kind === "run" || row.kind === "member");
  assert.deepEqual(tree.map((row) => [row.kind, row.block?.id, row.depth, row.last]), [["member", "thought", 1, true]]);
});

test("an opened run shows each step on its stem; the parent stem continues past a run that is not last", () => {
  const first = runKey("turn-1", blocks[1]);
  const rows = rowsFor(new Set(["turn-1", first]));
  const members = rows.filter((row) => row.kind === "member" && row.depth === 2);
  assert.deepEqual(members.map((row) => row.block.id), ["c1", "read", "thought", "c2"]);
  assert.deepEqual(members.map((row) => row.stems), [[true], [true], [true], [true]]);
  assert.deepEqual(members.map((row) => row.last), [false, false, false, true]);
  assert.equal(rows.find((row) => row.key === first).expanded, true);
});

test("unchanged folds keep their row objects", () => {
  const expanded = new Set(["turn-1"]);
  const turns = createTurnRows("thread");
  const tree = createWorkTree();
  const once = tree(turns(blocks, expanded), expanded);
  const again = tree(turns(blocks, expanded), expanded);
  const pick = (rows) => rows.filter((row) => row.kind === "run" || row.kind === "worked");
  pick(once).forEach((row, i) => assert.equal(row, pick(again)[i]));
});

// Every vertical line a row draws must be met by the next row: one that reaches a row's bottom continues at
// the top of the next, and one that starts at a row's top continues one from the row above. A stem below its
// level's last elbow (the stray line under an open last run) breaks the first rule.
const reaching = (row, side) =>
  new Set(
    row.kind === "worked" || row.kind === "run" || row.kind === "member"
      ? railLines(row).filter((line) => (side === "bottom" ? line.to === "bottom" : line.from === "top")).map((line) => line.level)
      : [],
  );
const assertConnected = (rows, name) => {
  rows.forEach((row, i) => {
    const below = rows[i + 1] ? reaching(rows[i + 1], "top") : new Set();
    for (const level of reaching(row, "bottom")) assert.ok(below.has(level), `${name}: row ${row.key} leaves level ${level} dangling below it`);
    const above = i > 0 ? reaching(rows[i - 1], "bottom") : new Set();
    for (const level of reaching(row, "top")) assert.ok(above.has(level), `${name}: row ${row.key} starts level ${level} from nothing`);
  });
};
const subsets = (keys) => keys.reduce((all, key) => all.flatMap((set) => [set, [...set, key]]), [[]]);

test("no line runs past a level's last elbow, settled, for every open and closed combination", () => {
  const runs = [runKey("turn-1", blocks[1]), runKey("turn-1", blocks[6])];
  for (const open of subsets(["turn-1", ...runs])) assertConnected(rowsFor(new Set(open)), `settled {${open.join(", ")}}`);
});

test("an open last run hangs its stem from its own glyph, not the level above", () => {
  const last = runKey("turn-1", blocks[6]);
  const rows = rowsFor(new Set(["turn-1", last]));
  const run = rows.find((row) => row.key === last);
  assert.equal(run.last, true);
  assert.deepEqual(railLines(run), [
    { level: 0, from: "top", to: "elbow" },
    { level: 1, from: "glyph", to: "bottom" },
  ]);
  assertConnected(rows, "open last run");
});

const live = { turnId: "turn-2", at: "2026-12-01T00:01:00Z", origin: { kind: "root" } };
const liveCall = (id, seq, cmd, state = {}) => ({ ...command(id, seq, cmd), ...live, ...state });
const liveBlocks = [
  ...blocks,
  { ...user, ...live, id: "user-2", seq: 11 },
  liveCall("l1", 12, "rg open"),
  liveCall("l2", 13, "pnpm typecheck"),
  { ...narration, ...live, id: "live-narration", messageId: "m3", seq: 14 },
  liveCall("l3", 15, "pnpm test", { complete: false, output: "" }),
  liveCall("l4", 16, "pnpm lint", { isError: true, output: "1 error" }),
];
const liveRows = (expanded) => createWorkTree()(createTurnRows("thread")(liveBlocks, expanded), expanded);

test("a live turn's calls outside a run hang on the tree like a run's steps", () => {
  const rows = liveRows(new Set()).filter((row) => row.key.startsWith("turn-2:"));
  assert.deepEqual(
    rows.map((row) => [row.kind, row.kind === "member" ? row.block.id : row.kind === "run" ? row.label : row.block?.id, row.depth, row.end]),
    [
      ["block", "user-2", undefined, undefined],
      ["run", "Ran 1 command · searched 1 time", 0, true],
      ["block", "live-narration", undefined, undefined],
      ["member", "l3", 0, false],
      ["member", "l4", 0, true],
    ],
  );
  const again = createWorkTree();
  const turns = createTurnRows("thread");
  const once = again(turns(liveBlocks, new Set()), new Set());
  const twice = again(turns(liveBlocks, new Set()), new Set());
  assert.equal(once.find((row) => row.key.endsWith(":l4")), twice.find((row) => row.key.endsWith(":l4")));
});

test("no line runs past a level's last elbow in a live turn, for every open and closed combination", () => {
  const keys = ["turn-1", runKey("turn-1", blocks[1]), runKey("turn-1", blocks[6]), "turn-2:run:l1"];
  for (const open of subsets(keys)) assertConnected(liveRows(new Set(open)), `live {${open.join(", ")}}`);
});
