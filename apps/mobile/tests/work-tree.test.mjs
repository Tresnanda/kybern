import assert from "node:assert/strict";
import test from "node:test";
import { createTurnRows } from "../src/state/turnRows.ts";
import { createWorkTree, runKey } from "../src/features/workTreeModel.ts";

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
