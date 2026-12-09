import { test } from "node:test";
import assert from "node:assert/strict";
import {
  scheduleProposalAnswer,
  scheduleProposalInput,
  scheduleProposalLine,
  scheduleProposalSaved,
  scheduleTool,
  scheduleToolLabel,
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
