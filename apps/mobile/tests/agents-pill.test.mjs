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

test("at most three logos of active agents, then +N", () => {
  const children = ["claude-code", "codex", "cursor", "opencode", "acp"].map((kind) => ({ kind, phase: "working" }));
  const pill = agentsPill({ children, activeTasks: 0, waiting: 0, hasMark: known });
  assert.deepEqual(pill.marks, ["claude-code", "codex", "cursor"]);
  assert.equal(pill.more, 2);
});

test("finished agents leave the pill: plain icon, no dot, the label counts them", () => {
  const children = [
    { kind: "claude-code", phase: "finished" },
    { kind: "codex", phase: "finished" },
  ];
  const pill = agentsPill({ children, activeTasks: 0, waiting: 0, hasMark: known });
  assert.deepEqual(pill.marks, []);
  assert.equal(pill.more, 0);
  assert.equal(pill.running, false);
  assert.equal(pill.label, "Open agents. 2 finished");
});

test("only active harnesses show; an agent that needs you shows its logo without the running dot", () => {
  const children = [
    { kind: "codex", phase: "finished" },
    { kind: "claude-code", phase: "waiting" },
  ];
  const pill = agentsPill({ children, activeTasks: 0, waiting: 1, hasMark: known });
  assert.deepEqual(pill.marks, ["claude-code"]);
  assert.equal(pill.running, false);
  assert.equal(pill.label, "Open agents. 1 active agent, Claude Code. 1 needs you. 1 finished. 1 message waiting for you");
});

test("the label names the active agents, their harnesses, and what works", () => {
  const children = [
    { kind: "claude-code", phase: "working" },
    { kind: "codex", phase: "working" },
    { kind: "claude-code", phase: "finished" },
  ];
  const pill = agentsPill({ children, activeTasks: 0, waiting: 0, hasMark: known });
  assert.equal(pill.running, true);
  assert.deepEqual(pill.marks, ["claude-code", "codex"]);
  assert.equal(pill.label, "Open agents. 2 active agents, Claude Code and Codex. 2 working. 1 finished");
});

test("a running process alone shows the dot", () => {
  const pill = agentsPill({ children: [], activeTasks: 2, waiting: 0, hasMark: known });
  assert.equal(pill.running, true);
  assert.deepEqual(pill.marks, []);
  assert.equal(pill.label, "Open agents. No agents yet. 2 processes running");
});

test("plates overlap by 40 %", () => {
  assert.equal(stackWidth(1), 20);
  assert.equal(stackWidth(3), 44);
});
