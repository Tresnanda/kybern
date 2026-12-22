import assert from "node:assert/strict";
import test from "node:test";
import { askParts, createQuestionAnswers, inSight, nextDrawing, revealAt, tapSends } from "../src/kui/questionModel.ts";
import { createTurnRows } from "../src/state/turnRows.ts";

test("the plain card, once open, stays: the reader may be answering in it", () => {
  const after = (...steps) => steps.reduce(nextDrawing, undefined);
  assert.equal(after("starting", "block"), "block");
  assert.equal(after("starting", "card", "starting"), "card", "too slow to start");
  assert.equal(after("starting", "card", "block"), "both", "and drawn after all");
  assert.equal(after("both", "block"), "both");
  assert.equal(after("block", "card"), "card", "it failed while the reader used it");
});

test("a waiting question has one place to answer, and the block outlives its answer", () => {
  const at = (now, drawing, waiting = true, sending = false) => {
    const { block, plain, bar } = askParts({ now, drawing, waiting, sending });
    return [block && "block", plain && "plain", bar && "line"].filter(Boolean).join("+");
  };
  assert.equal(at("starting", "starting"), "block", "the block's place, no card yet");
  assert.equal(at("block", "block"), "block+line");
  assert.equal(at("both", "both"), "block+plain", "the card has its own buttons");
  assert.equal(at("card", "card"), "plain");
  assert.equal(at("starting", "card"), "plain", "gave up on it");
  assert.equal(at("block", "both"), "block+plain", "it came late; the card stays");
  assert.equal(at("block", "block", true, true), "block", "answered from the tap on");
  assert.equal(at("block", null, false), "block");
  assert.equal(at("card", null, false), "plain", "the record of any question");
});

test("a tap answers once, then speaks as a message, and never says the same thing twice", () => {
  assert.equal(tapSends({ pending: true, sending: false, again: false }), "answer");
  assert.equal(tapSends({ pending: true, sending: true, again: false }), "nothing");
  // The outcome came in between two quick taps on one button.
  assert.equal(tapSends({ pending: false, sending: false, again: true }), "nothing");
  assert.equal(tapSends({ pending: false, sending: false, again: false }), "message");
});

test("an answer goes out once, is confirmed only when taken, and a failed one opens the question again", async () => {
  const calls = [];
  const taken = [];
  const answers = createQuestionAnswers({
    respond: (approval, decision) => new Promise((resolve, reject) => calls.push({ decision, resolve, reject })),
    accepted: (decision) => taken.push(decision),
    failed: (error) => error.message,
  });
  const card = { id: "a1", thread_id: "t" };
  const yes = { decision: "submit", response: { ui: { label: "Yes" } } };
  const first = answers.tap(card, yes);
  assert.equal(await answers.tap(card, { decision: "deny" }), false, "Skip while the answer is on its way");
  assert.equal(answers.send(card, { decision: "submit", response: { reply: "No" } }), null, "typed words go as a message instead");
  assert.equal(calls.length, 1);
  assert.deepEqual([answers.sending("a1"), taken.length], [yes, 0]);
  calls[0].reject(new Error("offline"));
  assert.equal(await first, false);
  assert.deepEqual([answers.sending("a1"), answers.failure("a1"), taken.length], [null, "offline", 0]);

  const second = answers.tap(card, yes);
  assert.equal(answers.failure("a1"), null);
  calls[1].resolve();
  assert.equal(await second, true);
  assert.equal(taken.length, 1);
  // Taken, but the transcript does not say so yet: still nothing more to send.
  assert.equal(await answers.tap(card, yes), false);
  assert.equal(calls.length, 2);
  answers.settle("a1");
  assert.equal(answers.sending("a1"), null);

  // What the reader typed stays theirs: the composer hears the failure, the block does not repeat it.
  const typed = answers.send(card, { decision: "submit", response: { reply: "No" } });
  calls[2].reject(new Error("offline"));
  await assert.rejects(typed, /offline/);
  assert.equal(answers.failure("a1"), null);
});

test("a block under the header or the composer is out of sight", () => {
  const view = { scroll: 1000, height: 800, header: 100, footer: 200 }; // sees 1100 to 1600
  assert.equal(inSight({ top: 1200, height: 300 }, view), true);
  assert.equal(inSight({ top: 1600, height: 300 }, view), false, "behind the composer");
  assert.equal(inSight({ top: 850, height: 260 }, view), false, "behind the header");
  assert.equal(inSight({ top: 1540, height: 240 }, view), true, "a quarter of a short one");
  assert.equal(inSight({ top: 1500, height: 2000 }, view), false, "too little of a tall one");
  assert.equal(inSight({ top: 0, height: 4000 }, view), true, "taller than the screen");
  // Show puts it where it is in sight.
  for (const height of [120, 480, 3000]) {
    const at = revealAt(height, view);
    assert.equal(inSight({ top: view.scroll + at, height }, view), true);
    assert(at >= view.header + 12);
  }
});

const turn = { turnId: "t1", at: "2026-12-22T00:00:00Z", origin: { kind: "root" } };
const tool = (id, seq, name, input = {}, complete = true) => ({ ...turn, kind: "tool", id, seq, call: { id, name, input }, stream: "", output: "", complete, isError: false });
const ui = "<Choice options={['A', 'B']} />";
const question = (decision = null, input = { ui }) => ({
  ...turn,
  kind: "approval",
  id: "approval:a1",
  seq: 4,
  approval: { id: "a1", thread_id: "t", tool_name: "AskUserQuestion", tool_call_id: null, input: { questions: [], ...input }, summary: "Which?" },
  decision,
});
const user = { ...turn, kind: "user", id: "u", seq: 1, message: { parts: [{ type: "text", text: "Go" }] } };
const answer = { ...turn, kind: "assistant", id: "m", messageId: "m", segment: 0, seq: 6, text: "Done.", thinking: "", complete: true };
const end = { ...turn, kind: "turn_end", id: "end", seq: 7, terminalMessageId: "m", stopReason: "completed", durationMs: 1000, error: null, costUsd: null, usage: {} };
const before = [user, tool("r1", 2, "Read"), tool("r2", 2.5, "Read")];
const chosen = { decision: "submit", response: { ui: { label: "A", node: "0" } } };

test("a question's block stands in for the call that asked, and keeps its row when it is answered and the turn ends", () => {
  const project = createTurnRows("t");
  const keys = (blocks) => project(blocks, new Set()).map((row) => row.key);
  const mine = "t1:approval:approval:a1";
  const waiting = keys([...before, tool("ask", 3, "mcp__kybern__kybern_ask_user", { ui }, false), question()]);
  assert.equal(waiting.at(-1), mine);
  assert(!waiting.some((key) => key.includes("ask")), "the call is the block");
  const after = [...before, tool("ask", 3, "mcp__kybern__kybern_ask_user", { ui }), question(chosen), tool("r3", 5, "Read")];
  assert(keys(after).includes(mine), "an answer does not fold it away");
  const settled = project([...after, answer, end], new Set());
  const order = settled.map((row) => (row.kind === "block" ? row.block.kind : row.kind));
  assert.deepEqual(order, ["user", "work", "approval", "assistant", "turn_end"]);
  assert.equal(settled[2].key, mine);
  assert.match(settled[1].label, /^3 steps/, "the call that asked is not counted");
});

test("a plain question, and one an older daemon asked, keep their rows", () => {
  const rows = createTurnRows("t")([...before, tool("ask", 3, "mcp__kybern__kybern_ask_user", { ui }), question(chosen, {}), answer, end], new Set(["t1"]));
  assert(rows.some((row) => row.kind === "block" && row.block.id === "ask"));
  assert(rows.find((row) => row.kind === "block" && row.block.kind === "approval").nested, "folded with the work");
});
