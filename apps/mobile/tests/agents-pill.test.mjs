import assert from "node:assert/strict";
import test from "node:test";
import { agentsPill, pillHarnesses, stackWidth } from "../src/features/agentsPillModel.ts";

const known = (kind) => ["claude-code", "codex", "cursor", "opencode"].includes(kind);

test("no agents: the plain icon and a label that says so", () => {
  const pill = agentsPill({ children: [], activeTasks: 0, waiting: 0, hasMark: known });
  assert.deepEqual(pill.marks, []);
  assert.equal(pill.running, false);
  assert.equal(pill.label, "Open agents. No agents yet");
});

test("harnesses are distinct, first-seen order, unknown ones fold into one generic mark", () => {
  assert.deepEqual(pillHarnesses(["codex", "claude-code", "codex", "acp", undefined], known), ["codex", "claude-code", null]);
});

test("at most three logos, then +N", () => {
  const children = ["claude-code", "codex", "cursor", "opencode", "acp"].map((kind) => ({ kind, running: false }));
  const pill = agentsPill({ children, activeTasks: 0, waiting: 0, hasMark: known });
  assert.deepEqual(pill.marks, ["claude-code", "codex", "cursor"]);
  assert.equal(pill.more, 2);
});

test("the label names how many agents, which harnesses, and what is running or waiting", () => {
  const children = [
    { kind: "claude-code", running: true },
    { kind: "codex", running: false },
    { kind: "claude-code", running: false },
  ];
  const pill = agentsPill({ children, activeTasks: 0, waiting: 1, hasMark: known });
  assert.equal(pill.running, true);
  assert.equal(pill.label, "Open agents. 3 agents, Claude Code and Codex. 1 working. 1 message waiting for you");
});

test("a running process alone marks the pill as active", () => {
  const pill = agentsPill({ children: [], activeTasks: 2, waiting: 0, hasMark: known });
  assert.equal(pill.running, true);
  assert.equal(pill.label, "Open agents. No agents yet. 2 processes running");
});

test("plates overlap by 40 %", () => {
  assert.equal(stackWidth(1), 20);
  assert.equal(stackWidth(3), 44);
});
