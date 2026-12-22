import assert from "node:assert/strict";
import test from "node:test";
import { chosenAnswers } from "../src/requestCards.ts";
import { answeredOption, unshownAnswer } from "../src/ui/replies.ts";
import { asksWithBlock, blockAnswer, lateReply, questionDrawing, questionOutcome, questionReplies, questionUi, typedAnswer } from "../src/ui/question.ts";

const card = (input = {}, extra = {}) => ({
  id: "a1",
  tool_name: "AskUserQuestion",
  tool_call_id: null,
  input: { questions: [{ question: "Which city?", options: [{ label: "Portland" }, { label: "Austin" }] }], ui: "<Choice options={['Portland', 'Austin']} />", ...input },
  questions: [{ id: "Which city?", question: "Which city?", options: [{ label: "Portland" }, { label: "Austin" }], multi_select: false, allow_custom: true, secret: false, attachments: true }],
  ...extra,
});
const options = [{ label: "Portland", value: "pdx" }, { label: "Austin", value: "aus" }];

test("only the daemon's own question is asked with a block", () => {
  assert.equal(questionUi(card()), "<Choice options={['Portland', 'Austin']} />");
  assert.equal(questionUi(card({ ui: " " })), null);
  assert.equal(questionUi(card({}, { tool_call_id: "toolu_1" })), null, "a harness's input is not an answerable block");
  assert.equal(questionUi(card({}, { tool_name: "request_user_input" })), null);
  assert.equal(questionUi(null), null);
});

test("an answer marks the block, whoever gave it and however", () => {
  const read = (decision) => questionReplies(card(), decision);
  const tapped = read(blockAnswer({ text: "Portland", label: "Portland", value: "pdx" }, "0"));
  assert.equal(answeredOption("0", options, tapped).label, "Portland");
  // The plain card of a phone, and the default a deadline picked.
  for (const response of [{ answers: { "Which city?": "Austin" } }, { answers: { "Which city?": "Austin" }, auto: { at: "2026-12-22T00:00:00Z", waited_seconds: 30 } }]) {
    assert.equal(answeredOption("0", options, read({ decision: "submit", response })).label, "Austin");
  }
  // A label no option has shows under the block.
  assert.equal(unshownAnswer([], read({ decision: "submit", response: { answers: { "Which city?": "Boise" } } })).label, "Boise");
  assert.equal(read({ decision: "submit", response: { reply: "Neither" } }), null);
  assert.equal(read(null), null);
  const later = { answers: [{ label: "Austin", text: "x", value: "aus" }], fixAsked: false };
  assert.equal(answeredOption("0", options, questionReplies(card(), { decision: "deny", reason: "timed out" }, later)).label, "Austin", "a tap after the agent went on counts too");
});

test("what a control sends stays within what the daemon takes", () => {
  const { response } = blockAnswer({ text: "x".repeat(4000) });
  assert.equal(response.ui.label.length, 200);
  assert.equal(response.ui.text.length, 4000);
  assert.deepEqual(blockAnswer({ text: "Go", label: "Go\u202e  now" }).response, { ui: { label: "Go now", text: "Go" } }, "the label is one line with nothing unseen");
  assert.deepEqual(chosenAnswers(card(), blockAnswer({ text: "Use 5", label: "5 euros" })), ["5 euros"]);
});

test("typed words answer; anything else goes as a message", () => {
  assert.deepEqual(typedAnswer({ parts: [{ type: "text", text: " Neither " }] }), { decision: "submit", response: { reply: "Neither" } });
  assert.equal(typedAnswer({ parts: [{ type: "text", text: " " }] }), null);
  assert.equal(typedAnswer({ parts: [{ type: "text", text: "See" }, { type: "attachment", asset_id: "x" }] }), null);
  assert.deepEqual(lateReply(card(), { kind: "reply", text: "Portland" }), { kind: "reply", label: "Portland", text: "For “Which city?”: Portland" });
});

test("one quiet line says what the controls cannot show", () => {
  const line = (decision, by) => questionOutcome(decision, "Claude", by)?.text ?? null;
  assert.equal(line({ decision: "submit", response: { reply: "Neither" } }), "You replied: Neither");
  assert.equal(line({ decision: "deny" }), "Skipped");
  assert.equal(line({ decision: "deny", reason: "timed out" }), "Timed out, Claude went on without it");
  assert.equal(line({ decision: "deny", reason: "turn ended" }), "The turn ended before an answer");
  // Said by the block, or by the record every question leaves.
  for (const decision of [null, blockAnswer({ text: "A" }), { decision: "deny", reason: "daemon restarted" }, { decision: "submit", response: { answers: {}, auto: { at: "", waited_seconds: 1 } } }]) assert.equal(line(decision), null);
  assert.equal(line({ decision: "submit", response: { reply: "x" } }, { thread_id: "t", title: "Lead" }), null);
});

test("the plain card stands in when the block cannot answer", () => {
  const node = (type, props = {}, children = []) => ({ kind: "element", id: type, type, props, children });
  const error = { kind: "error", id: "e", message: "x" };
  const at = (source, nodes, status = "ready") => questionDrawing(source, { status, nodes });
  const choice = node("Choice", { options: ["A"] });
  assert.equal(at("<Choice options={['A']} />", [], "streaming"), "starting");
  assert.equal(at("<Choice options={['A']} />", [], "failed"), "card");
  assert.equal(at("<Choice options={x} />", [error]), "card");
  assert.equal(at("<Choice options={['A']} />", [choice]), "block");
  assert.equal(at("<Text>Hi</Text>", [node("Text")]), "both", "nothing to answer with");
  // A choice the block only keeps answers nothing; one with a button that replies does.
  const kept = "<Choice options={['A']} onChoose={(v) => setPick(v)} />";
  assert.equal(at(kept, [node("Choice", { options: ["A"], onChoose: { $handler: "h" } })]), "both");
  assert.equal(at(`${kept}<Button onClick={() => kybern.reply(pick)}>Go</Button>`, [node("Button", { onClick: { $handler: "h" } })]), "block");
  // Behind a step the reader has yet to open.
  assert.equal(at("{step === 2 && <Choice options={['A']} />}", [node("Button", { onClick: { $handler: "h" } })]), "block");
  // The part that would have replied may be the one that failed.
  assert.equal(at("<Text>Hi</Text><Choice options={x} />", [node("Text"), error]), "both");
  assert.equal(at("<Choice options={['A']} /><Oops />", [node("Stack", {}, [choice]), error]), "block");
});

test("the call that asked is known by its block, in every harness's spelling", () => {
  const ui = "<Choice options={['A']} />";
  assert.equal(asksWithBlock({ name: "mcp__kybern__kybern_ask_user", input: { ui } }), true);
  assert.equal(asksWithBlock({ name: "kybern_ask_user", input: { arguments: { ui } } }), true);
  assert.equal(asksWithBlock({ name: "kybern_ask_user", input: { questions: [] } }), false);
  assert.equal(asksWithBlock({ name: "kybern_html_publish", input: { ui } }), false);
});
