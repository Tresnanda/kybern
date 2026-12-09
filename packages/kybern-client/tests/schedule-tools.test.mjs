import { test } from "node:test";
import assert from "node:assert/strict";
import {
  scheduleProposalAgent,
  scheduleProposalAnswer,
  scheduleProposalInput,
  scheduleProposalTiming,
  scheduleProposalLine,
  scheduleProposalSaved,
  scheduleTool,
  scheduleToolLabel,
  withScheduleComputer,
} from "../src/scheduleTools.ts";
import { toolLine } from "../src/toolActivity.ts";

const draft = {
  name: "Morning CI check",
  prompt: "Check last night's CI runs.",
  project_id: "p",
  provider: { kind: "claude_code" },
  machine: { kind: "home" },
  timing: { kind: "daily", time: "09:00" },
  time_zone: "UTC",
  thread_policy: "new_each",
  missed: "skip",
  enabled: true,
};
const approval = (input) => ({ tool_name: "kybern_schedule_proposal", input });

test("a proposal card reads its draft and words, and refuses anything else", () => {
  const input = scheduleProposalInput(approval({ draft, words: { name: "Morning CI check", timing: "Every day at 09:00 (UTC)" }, computers: [{ machine: { kind: "any" }, label: "Any computer" }, "junk"] }));
  assert.equal(input.words.timing, "Every day at 09:00 (UTC)");
  assert.equal(input.words.agent, "");
  assert.deepEqual(input.computers.map((choice) => choice.machine.kind), ["any"]);
  assert.equal(scheduleProposalInput({ tool_name: "Bash", input: { draft } }), null);
  assert.equal(scheduleProposalInput(approval({ draft: { name: "x" }, words: {} })), null);
});

test("an older client's Allow saves the proposal; an edit saves the whole edited draft", () => {
  const input = scheduleProposalInput(approval({ draft, words: { name: draft.name } }));
  assert.equal(scheduleProposalSaved(input, { decision: "allow_once" }), input.draft);
  const edited = { ...draft, name: "CI at nine" };
  assert.deepEqual(scheduleProposalAnswer(edited), { decision: "submit", response: { draft: edited } });
  assert.equal(scheduleProposalLine(input, scheduleProposalAnswer(edited)), "Approved schedule “CI at nine”");
  assert.equal(scheduleProposalLine(input, { decision: "deny", reason: null }), "Declined schedule “Morning CI check”");
  assert.equal(scheduleProposalLine(input, null, false), "Proposal ended: the agent stopped before you answered");
});

test("schedule tools read as what they did, under any harness's spelling", () => {
  assert.equal(scheduleTool("mcp__kybern__kybern_schedule"), "schedule");
  assert.equal(scheduleTool("kybern_schedules_list"), "schedules_list");
  assert.equal(scheduleTool("kybern_scheduler"), null);
  assert.equal(scheduleToolLabel("schedule", { name: "Nightly" }, true), "Proposed schedule “Nightly”");
  assert.equal(scheduleToolLabel("schedule", { schedule_id: "s", enabled: false, operation_id: "o" }, true), "Paused a schedule");
  assert.equal(scheduleToolLabel("schedule", { schedule_id: "s", enabled: true, prompt: "x" }, false), "Updating a schedule");
  assert.equal(toolLine({ id: "1", name: "mcp__kybern__kybern_schedule_delete", input: {} }).verb, "Deleted a schedule");
});

test("a default zone follows the computer that will keep the schedule; one set on purpose stays", () => {
  const tokyo = { machine: { kind: "fixed", machine_id: "b", name: "Box B" }, label: "Box B", time_zone: "Asia/Tokyo" };
  const input = scheduleProposalInput(approval({ draft, words: { timing: "Every day at 09:00 (UTC)" }, computers: [tokyo, { machine: { kind: "home" }, label: "Mac", time_zone: "" }] }));
  assert.equal(input.computers[0].time_zone, "Asia/Tokyo");
  assert.equal(input.computers[1].time_zone, undefined, "an empty zone is no zone");
  const moved = withScheduleComputer(input.draft, input.computers[0]);
  assert.deepEqual([moved.machine, moved.time_zone], [tokyo.machine, "Asia/Tokyo"]);
  assert.equal(scheduleProposalTiming(input, moved), "Every day at 09:00 (Asia/Tokyo)");
  // A choice without a zone (the agent named one, or the timing is an instant) keeps the draft's.
  assert.equal(withScheduleComputer(moved, input.computers[1]).time_zone, "Asia/Tokyo");
  assert.equal(scheduleProposalTiming(input, input.draft), "Every day at 09:00 (UTC)");
});

test("the card names the model by its display name, from the daemon or the client's catalog", () => {
  const withModel = { ...draft, model: "claude-haiku-5-5" };
  const older = scheduleProposalInput(approval({ draft: withModel, words: { agent: "Claude Code · claude-haiku-5-5 · low" } }));
  assert.equal(scheduleProposalAgent(older, "Claude Haiku 5.5"), "Claude Code · Claude Haiku 5.5 · low");
  assert.equal(scheduleProposalAgent(older, null), "Claude Code · claude-haiku-5-5 · low");
  const newer = scheduleProposalInput(approval({ draft: withModel, words: { agent: "Claude Code · Claude Haiku 5.5 · Low", model_name: "Claude Haiku 5.5" } }));
  assert.equal(newer.words.model_name, "Claude Haiku 5.5");
  assert.equal(scheduleProposalAgent(newer, "Something else"), "Claude Code · Claude Haiku 5.5 · Low");
});
