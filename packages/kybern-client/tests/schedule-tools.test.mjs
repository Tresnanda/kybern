import { test } from "node:test";
import assert from "node:assert/strict";
import {
  scheduleChoiceLabel,
  scheduleProposalAgent,
  scheduleProposalAnswer,
  scheduleProposalInput,
  scheduleProposalTiming,
  scheduleProposalLine,
  scheduleProposalModel,
  scheduleProposalRecord,
  scheduleProposalSaved,
  scheduleProposalZone,
  scheduleTimingWords,
  scheduleTool,
  scheduleToolLabel,
  withScheduleComputer,
} from "../src/scheduleTools.ts";
import { toolLine } from "../src/toolActivity.ts";
import { clockLabel } from "../src/scheduleFormat.ts";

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

test("a settled card leaves one line, and the chips name the model without its harness", () => {
  const input = scheduleProposalInput(approval({ draft: { ...draft, model: "claude-haiku-5-5" }, words: { name: draft.name, timing: "Every weekday at 09:00 (UTC)", agent: "Claude Code · Claude Haiku 5.5 · Low", model_name: "Claude Haiku 5.5" } }));
  assert.equal(scheduleTimingWords(input.words.timing), "Every weekday at 09:00");
  assert.equal(scheduleProposalModel(input), "Claude Haiku 5.5 · Low");
  const done = scheduleProposalRecord(input, scheduleProposalAnswer({ ...draft, name: "CI at nine" }));
  assert.deepEqual([done.tone, done.glyph, done.parts, done.detail], ["done", "check", [{ text: "Scheduled " }, { text: "CI at nine", strong: true }], "every weekday at 09:00"]);
  assert.equal(scheduleProposalRecord(input, { decision: "deny", reason: null }).parts[0].text, "Declined schedule “Morning CI check”");
  assert.equal(scheduleProposalRecord(input, null, true), null, "a card still waiting on a live turn is the card");
  assert.equal(scheduleProposalRecord(input, null, false).tone, "ended");
  assert.equal(scheduleProposalZone(input.draft, "UTC"), null, "the viewer's own zone is not worth a row");
  assert.match(scheduleProposalZone({ time_zone: "Asia/Makassar" }, "UTC"), /^Makassar time/);
});

test("the settled line says the timing the user saved, in words, not the one the agent proposed", () => {
  const input = scheduleProposalInput(approval({ draft, words: { name: draft.name, timing: "Every day at 09:00 (UTC)" } }));
  const settled = (timing) => scheduleProposalRecord(input, scheduleProposalAnswer({ ...draft, timing })).detail;
  // Edited in the card or the editor, then approved: the edit wins.
  assert.equal(settled({ kind: "weekly", days: [5, 1], time: "18:30" }), `every Monday and Friday at ${clockLabel("18:30")}`);
  assert.equal(settled({ kind: "every_hours", hours: 4, from: "" }), "every 4 hours");
  // A cron line reads in words where it says no more than a day and a time, and never as bare cron text otherwise.
  assert.equal(settled({ kind: "cron", expr: "30 8 * * 1-5" }), `every weekday at ${clockLabel("08:30")}`);
  assert.equal(settled({ kind: "cron", expr: "*/15 * * * *" }), "on the cron line “*/15 * * * *”");
  // The card's own line names the zone of an edited clock time; an unchanged timing keeps the daemon's words.
  assert.equal(scheduleProposalTiming(input, { ...draft, timing: { kind: "daily", time: "07:00" } }), `Every day at ${clockLabel("07:00")} (UTC)`);
  assert.equal(settled(draft.timing), "every day at 09:00");
  // An agent's own cron proposal, approved as it was, reads in words too.
  const cron = scheduleProposalInput(approval({ draft: { ...draft, timing: { kind: "cron", expr: "0 9 * * 1" } }, words: { name: draft.name, timing: "Cron “0 9 * * 1” (UTC)" } }));
  assert.equal(scheduleProposalRecord(cron, { decision: "allow_once" }).detail, `every Monday at ${clockLabel("09:00")}`);
});

test("“this computer” is the reader's own machine, not the one whose daemon asked", () => {
  const home = { machine: { kind: "home" }, label: "satyamas (this computer)" };
  const fedora = { machine: { kind: "fixed", machine_id: "f", name: "fedora" }, label: "fedora" };
  const any = { machine: { kind: "any" }, label: "Any computer with this project" };
  // The thread runs here.
  assert.equal(scheduleChoiceLabel(home, { askerIsHere: true, hereId: "s" }), "satyamas (this computer)");
  // The thread runs on satyamas and the reader is at fedora.
  const there = { askerIsHere: false, hereId: "f" };
  assert.deepEqual([home, fedora, any].map((choice) => scheduleChoiceLabel(choice, there)), ["satyamas", "fedora (this computer)", "Any computer with this project"]);
  // A phone is never "this computer".
  assert.equal(scheduleChoiceLabel(home, { askerIsHere: false }), "satyamas");
});
