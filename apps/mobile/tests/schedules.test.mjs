// Schedules on the phone: one list from every machine, which machine takes a new or changed schedule, what a row says, and the
// numbers behind the time wheels. Pure rules; the screens and the store that reads the machines are not run here.
import assert from "node:assert/strict";
import test from "node:test";
import { mergeLists } from "../../../packages/kybern-client/src/scheduleHomes.ts";
import { clockLabel } from "../../../packages/kybern-client/src/scheduleFormat.ts";
import { agentMachine, draftOf, groupSchedules, moveTarget, openableThread, phoneMachines, planCreate, planSave, projectCopiesOf, encodeComputersParam, parseComputersParam, proposalAnswerDraft, proposalComputerLabel, proposalLink, proposalZone, runThread, runsOnChoices, scheduleRow } from "../src/state/schedulesModel.ts";
import { dayItems, dayItemsFor, hourItems, joinTime, onceAt, splitTime } from "../src/state/scheduleTime.ts";

const schedule = (id, patch = {}) => ({
  id,
  name: id,
  prompt: "Check CI",
  project_id: "p-mac",
  provider: { kind: "claude-code", instance: "default" },
  machine: { kind: "home" },
  timing: { kind: "weekly", days: [1, 2, 3, 4, 5], time: "09:00" },
  time_zone: "UTC",
  thread_policy: "new_each",
  missed: "skip",
  enabled: true,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
  ...patch,
});
const machines = [
  { machineId: "mac", name: "MacBook", live: true },
  { machineId: "fedora", name: "fedora", live: true },
  { machineId: "old", name: "old box", live: false },
];
// The same repository on three machines, each with its own project id.
const projects = projectCopiesOf([
  { primary: { project: { id: "p-mac" } }, instances: [{ machineId: "mac", project: { id: "p-mac" } }, { machineId: "fedora", project: { id: "p-fed" } }] },
  { primary: { project: { id: "p-only-mac" } }, instances: [{ machineId: "mac", project: { id: "p-only-mac" } }] },
]);
const keeping = (...ids) => phoneMachines((id) => ids.includes(id));
const now = new Date(2026, 11, 9, 8, 0);

test("the list is one group per machine, newest first, with the machines' own order", () => {
  const listed = mergeLists({
    fedora: { schedules: [schedule("review", { project_id: "p-fed", created_at: "2026-12-02T00:00:00Z" }), schedule("old", { project_id: "p-fed" })], offline: false },
    mac: { schedules: [schedule("daily")], offline: false },
  });
  const groups = groupSchedules(listed, machines, { projects });
  assert.deepEqual(groups.map((g) => [g.name, g.schedules.map((s) => s.id)]), [["MacBook", ["daily"]], ["fedora", ["review", "old"]]]);
});

test("a machine that is away keeps its last list, marked unavailable", () => {
  const listed = mergeLists({ old: { schedules: [schedule("late", { project_id: "p-x" })], offline: true } });
  const [group] = groupSchedules(listed, machines, { projects });
  assert.equal(group.offline, true);
  assert.equal(group.schedules[0].unavailable, true);
  assert.equal(scheduleRow(group.schedules[0], { machineName: group.name, projectName: "kybern", now }).subtitle, `${scheduleRow(group.schedules[0], { machineName: group.name, now }).subtitle} · kybern`);
  assert.equal(scheduleRow(group.schedules[0], { machineName: group.name, now }).unavailable, true);
});

test("a machine that still says online but whose list didn't load is away", () => {
  const listed = mergeLists({ fedora: { schedules: [schedule("cached", { project_id: "p-fed" })], offline: true } });
  const [group] = groupSchedules(listed, machines, { projects });
  assert.equal(group.name, "fedora");
  assert.equal(group.offline, true);
});

test("a project filter finds the schedule whichever machine's checkout it uses", () => {
  const listed = mergeLists({
    mac: { schedules: [schedule("here"), schedule("other", { project_id: "p-only-mac" })], offline: false },
    fedora: { schedules: [schedule("there", { project_id: "p-fed" })], offline: false },
  });
  const groups = groupSchedules(listed, machines, { project: "p-mac", projects });
  assert.deepEqual(groups.map((g) => g.schedules.map((s) => s.id)), [["here"], ["there"]]);
  assert.deepEqual(groupSchedules(listed, machines, { project: "p-only-mac", projects }).map((g) => g.schedules.map((s) => s.id)), [["other"]]);
});

test("a row says the timing and the next run, or that it is paused, and names a failed last run", () => {
  const next = new Date(2026, 11, 10, 9, 0).toISOString();
  const kept = { ...schedule("ci", { next_run_at: next }), holder: "mac" };
  const row = scheduleRow(kept, { machineName: "MacBook", projectName: "kybern", now });
  assert.match(row.subtitle, /^Weekdays at .+ · kybern\nNext tomorrow .+$/);
  assert.equal(row.failure, undefined);
  const paused = scheduleRow({ ...kept, enabled: false }, { machineName: "MacBook", now });
  assert.match(paused.subtitle, /^Weekdays at .+\nPaused$/);
  assert.equal(paused.paused, true);
  const failed = scheduleRow({ ...kept, last_run: { id: "r", schedule_id: "ci", occurrences: 1, trigger: "scheduled", started_at: next, machine_name: "MacBook", outcome: "failed", reason: "fedora is offline" } }, { machineName: "MacBook", now });
  assert.equal(failed.failure, "Last run didn’t start · fedora is offline");
  const ranFailed = scheduleRow({ ...kept, last_run: { ...failed, id: "r", schedule_id: "ci", occurrences: 1, trigger: "scheduled", started_at: next, machine_name: "MacBook", outcome: "failed", thread_id: "t1" } }, { machineName: "MacBook", now });
  assert.equal(ranFailed.failure, "Last run failed");
});

test("a row names a machine other than the one that keeps it, and a one-time schedule that has run is done", () => {
  const elsewhere = { ...schedule("x", { machine: { kind: "fixed", machine_id: "fedora", name: "fedora" } }), holder: "mac" };
  assert.match(scheduleRow(elsewhere, { machineName: "MacBook", projectName: "kybern", machineNameOf: () => "fedora", now }).subtitle, /^Weekdays at .+ · kybern · on fedora$/);
  const any = { ...schedule("y", { machine: { kind: "any" } }), holder: "mac" };
  assert.match(scheduleRow(any, { machineName: "MacBook", now }).subtitle, / · on any computer$/);
  const once = { ...schedule("z", { timing: { kind: "once", at: "2026-12-01T09:00:00Z" } }), holder: "mac" };
  assert.match(scheduleRow(once, { machineName: "MacBook", now }).subtitle, /Done$/);
});

test("a schedule opens its kept thread, else the last run's, on the machine that has it", () => {
  const base = { ...schedule("t"), holder: "mac" };
  assert.equal(openableThread(base), null);
  assert.deepEqual(openableThread({ ...base, thread_id: "t1", thread_machine_id: "fedora" }), { threadId: "t1", machineId: "fedora" });
  assert.deepEqual(openableThread({ ...base, thread_id: "t1" }), { threadId: "t1", machineId: "mac" });
  const run = { thread_id: "t2", outcome: "started", machine_id: "fedora" };
  assert.deepEqual(openableThread({ ...base, last_run: run }), { threadId: "t2", machineId: "fedora" });
  assert.equal(openableThread({ ...base, last_run: { thread_id: "t3", outcome: "skipped" } }), null);
  assert.deepEqual(runThread({ thread_id: "t4", outcome: "failed" }, "mac"), { threadId: "t4", machineId: "mac" });
  assert.equal(runThread({ thread_id: "t4", outcome: "starting" }, "mac"), null);
});

test("a schedule for a machine that keeps its own is made there, in that machine's project", () => {
  const draft = { ...draftOf({ ...schedule("n"), holder: "mac" }, projects, machines, keeping("fedora")), machine: { kind: "fixed", machine_id: "fedora", name: "fedora" } };
  const plan = planCreate({ draft, projects, machines, order: ["mac", "fedora"], m: keeping("fedora") });
  assert.equal(plan.ok, true);
  assert.equal(plan.machineId, "fedora");
  assert.equal(plan.draft.project_id, "p-fed");
  assert.deepEqual(plan.draft.machine, { kind: "home" });
});

test("a schedule for a machine that doesn't keep its own is made on the first machine with the project and asks it to run", () => {
  const draft = { ...draftOf({ ...schedule("n", { project_id: "p-only-mac" }), holder: "mac" }, projects, machines, keeping()), machine: { kind: "fixed", machine_id: "fedora", name: "fedora" } };
  const plan = planCreate({ draft, projects, machines, order: ["fedora", "mac"], m: keeping() });
  assert.equal(plan.machineId, "mac");
  assert.equal(plan.draft.project_id, "p-only-mac");
  assert.deepEqual(plan.draft.machine, { kind: "fixed", machine_id: "fedora", name: "fedora" });
});

test("a new schedule says why when no machine can take it", () => {
  const offline = { ...draftOf({ ...schedule("n"), holder: "mac" }, projects, machines, keeping()), machine: { kind: "fixed", machine_id: "old", name: "old box" } };
  const refused = planCreate({ draft: offline, projects, machines, order: ["mac"], m: keeping() });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /^old box is offline\. /);
  const lonely = { ...offline, project_id: "p-only-mac", machine: { kind: "any" } };
  const away = planCreate({ draft: lonely, projects, machines: machines.map((m) => ({ ...m, live: m.machineId === "fedora" })), order: ["mac", "fedora"], m: keeping() });
  assert.equal(away.ok, false);
  assert.match(away.reason, /^No computer that is online has this project/);
});

test("any computer is made on the first online machine with the project", () => {
  const draft = { ...draftOf({ ...schedule("n", { project_id: "p-fed" }), holder: "fedora" }, projects, machines, keeping()), machine: { kind: "any" } };
  const plan = planCreate({ draft, projects, machines, order: ["mac", "fedora"], m: keeping() });
  assert.equal(plan.machineId, "mac");
  assert.equal(plan.draft.project_id, "p-mac");
});

test("the editor shows Runs on as a machine: a schedule kept on fedora that runs home runs on fedora", () => {
  const kept = { ...schedule("k"), holder: "fedora", project_id: "p-fed" };
  const draft = draftOf(kept, projects, machines, keeping("fedora"));
  assert.deepEqual(draft.machine, { kind: "fixed", machine_id: "fedora", name: "fedora" });
  assert.equal(draft.project_id, "p-mac");
});

test("saving without changing Runs on updates in place and keeps the machine as stored", () => {
  const kept = { ...schedule("k"), holder: "fedora", project_id: "p-fed" };
  const m = keeping("fedora");
  const draft = { ...draftOf(kept, projects, machines, m), name: "Renamed" };
  const result = planSave({ schedule: kept, draft, projects, machines, m });
  assert.equal(result.ok, true);
  assert.equal(result.plan.kind, "update");
  assert.equal(result.plan.machineId, "fedora");
  assert.equal(result.plan.draft.project_id, "p-fed");
  assert.deepEqual(result.plan.draft.machine, { kind: "home" });
});

test("changing Runs on to a machine that keeps its own moves the schedule there", () => {
  const kept = { ...schedule("k", { project_id: "p-mac" }), holder: "mac" };
  const m = keeping("fedora", "mac");
  const draft = { ...draftOf(kept, projects, machines, m), machine: { kind: "fixed", machine_id: "fedora", name: "fedora" } };
  const result = planSave({ schedule: kept, draft, projects, machines, m });
  assert.deepEqual([result.plan.kind, result.plan.machineId, result.plan.to], ["move", "mac", "fedora"]);
  // A machine that doesn't keep its own leaves the schedule where it is.
  const stays = planSave({ schedule: kept, draft, projects, machines, m: keeping("mac") });
  assert.equal(stays.plan.kind, "update");
  // One that is away can't take it.
  const gone = planSave({ schedule: kept, draft, projects, machines: machines.map((x) => ({ ...x, live: x.machineId !== "fedora" })), m });
  assert.equal(gone.ok, false);
  assert.match(gone.reason, /^fedora is offline\./);
});

test("saving needs the keeping machine to have the project", () => {
  const kept = { ...schedule("k", { project_id: "p-fed" }), holder: "fedora" };
  const m = keeping("fedora");
  const draft = { ...draftOf(kept, projects, machines, m), project_id: "p-only-mac" };
  const result = planSave({ schedule: kept, draft, projects, machines, m });
  assert.equal(result.ok, false);
  assert.match(result.reason, /^fedora doesn’t have this project\./);
});

test("Move to is offered for a schedule made before its machine kept its own, and for any computer on one that sleeps", () => {
  const made = { ...schedule("a", { machine: { kind: "fixed", machine_id: "fedora", name: "fedora" } }), holder: "mac" };
  const online = (id) => id !== "old";
  assert.equal(moveTarget({ schedule: made, m: keeping("fedora"), online }), "fedora");
  assert.equal(moveTarget({ schedule: made, m: keeping(), online }), null);
  assert.equal(moveTarget({ schedule: { ...made, holder: "fedora" }, m: keeping("fedora"), online }), null);
  const any = { ...schedule("b", { machine: { kind: "any" } }), holder: "mac" };
  assert.equal(moveTarget({ schedule: any, m: keeping(), online, alwaysOn: ["fedora"] }), "fedora");
  assert.equal(moveTarget({ schedule: any, m: keeping(), online, alwaysOn: ["mac", "fedora"] }), null);
  assert.equal(moveTarget({ schedule: { ...any, unavailable: true }, m: keeping(), online, alwaysOn: ["fedora"] }), null);
});

test("Runs on offers every machine, and any computer only with another to choose", () => {
  const choices = runsOnChoices(machines);
  assert.deepEqual(choices.map((c) => c.title), ["MacBook", "fedora", "old box", "Any computer that’s online"]);
  assert.equal(choices[2].live, false);
  assert.equal(agentMachine({ kind: "fixed", machine_id: "fedora", name: "fedora" }, "mac", "home"), "fedora");
  assert.equal(agentMachine({ kind: "any" }, "mac", "home"), "mac");
  assert.equal(agentMachine({ kind: "any" }, undefined, "home"), "home");
});

test("the time wheels carry hours between a 12-hour and a 24-hour clock", () => {
  assert.deepEqual(splitTime("00:05", true), { hour: 12, minute: 5, pm: false });
  assert.deepEqual(splitTime("12:30", true), { hour: 12, minute: 30, pm: true });
  assert.deepEqual(splitTime("17:45", true), { hour: 5, minute: 45, pm: true });
  assert.deepEqual(splitTime("17:45", false), { hour: 17, minute: 45, pm: true });
  for (const time of ["00:00", "00:59", "09:00", "11:59", "12:00", "13:15", "23:59"]) {
    assert.equal(joinTime(splitTime(time, true), true), time, `12-hour round trip of ${time}`);
    assert.equal(joinTime(splitTime(time, false), false), time, `24-hour round trip of ${time}`);
  }
  assert.deepEqual(hourItems(true).map((h) => h.value), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.equal(hourItems(false).length, 24);
  assert.ok(clockLabel("09:00"));
});

test("the date wheel starts today, covers a year, and keeps a date that is past or beyond it", () => {
  const items = dayItems(new Date(2026, 11, 30, 23, 30));
  assert.deepEqual(items.slice(0, 3).map((d) => [d.value, d.label]).map(([v, l]) => [v, l === "Today" || l === "Tomorrow" ? l : "date"]), [["2026-12-30", "Today"], ["2026-12-31", "Tomorrow"], ["2027-01-01", "date"]]);
  assert.equal(items.length, 366);
  const stale = dayItemsFor("2026-01-05", new Date(2026, 11, 9));
  assert.equal(stale[0].value, "2026-01-05");
  assert.equal(dayItemsFor("2026-12-10", new Date(2026, 11, 9)).length, 366);
  assert.equal(new Date(onceAt("2026-12-10", "09:30")).getHours(), 9);
  assert.equal(onceAt("nonsense", "09:30"), null);
});

// ---- an agent's proposal, opened in the editor and answered from it ----

test("a proposal opens in the editor as its machine's project and computer, and goes back in that machine's terms", () => {
  const keeper = { machineId: "fedora", name: "fedora", live: true };
  const proposed = { ...draftOf(schedule("p"), projects, machines, keeping()), project_id: "p-fed", machine: { kind: "home" } };
  const link = proposalLink(proposed, keeper, projects);
  assert.equal(link.project_id, "p-mac");
  assert.deepEqual(link.machine, { kind: "fixed", machine_id: "fedora", name: "fedora" });
  // Another computer, or any, stays as chosen.
  assert.deepEqual(proposalLink({ ...proposed, machine: { kind: "any" } }, keeper, projects).machine, { kind: "any" });
  // The editor's draft answers in the terms of the machine that asked: its own project id, and "home" for itself.
  const answer = proposalAnswerDraft({ draft: link, proposedProject: "p-fed", keeper, projects, m: keeping() });
  assert.deepEqual(answer.ok && [answer.draft.project_id, answer.draft.machine], ["p-fed", { kind: "home" }]);
  const elsewhere = proposalAnswerDraft({ draft: { ...link, machine: { kind: "fixed", machine_id: "mac", name: "MacBook" } }, proposedProject: "p-fed", keeper, projects, m: keeping() });
  assert.deepEqual(elsewhere.ok && elsewhere.draft.machine, { kind: "fixed", machine_id: "mac", name: "MacBook" });
});

test("a proposal's project the phone doesn't know stays as proposed; another one the machine doesn't have is refused", () => {
  const keeper = { machineId: "fedora", name: "fedora", live: true };
  const unknown = { ...draftOf(schedule("p"), projects, machines, keeping()), project_id: "p-unlisted", machine: { kind: "home" } };
  const link = proposalLink(unknown, keeper, projects);
  assert.equal(link.project_id, "p-unlisted");
  const kept = proposalAnswerDraft({ draft: link, proposedProject: "p-unlisted", keeper, projects, m: keeping() });
  assert.equal(kept.ok && kept.draft.project_id, "p-unlisted");
  const refused = proposalAnswerDraft({ draft: { ...link, project_id: "p-only-mac" }, proposedProject: "p-unlisted", keeper, projects, m: keeping() });
  assert.equal(refused.ok, false);
});

test("the daemon's own machine is not 'this computer' on a phone", () => {
  assert.equal(proposalComputerLabel("MacBook (this computer)"), "MacBook");
  assert.equal(proposalComputerLabel("Any computer with this project"), "Any computer with this project");
});

test("changing a proposal's computer takes the zone its card gave that computer, and nothing when it gave none", () => {
  const choices = [
    { machine: { kind: "home" }, label: "fedora", time_zone: "Asia/Makassar" },
    { machine: { kind: "fixed", machine_id: "mac", name: "MacBook" }, label: "MacBook", time_zone: "Europe/Berlin" },
    { machine: { kind: "any" }, label: "Any computer" },
  ];
  const view = (machine) => proposalZone(machine, "fedora", choices, keeping());
  assert.equal(view({ kind: "fixed", machine_id: "fedora", name: "fedora" }), "Asia/Makassar");
  assert.equal(view({ kind: "fixed", machine_id: "mac", name: "MacBook" }), "Europe/Berlin");
  assert.equal(view({ kind: "any" }), null);
  // The editor gets the zones through its route param, and nothing else of the card's choices.
  const back = parseComputersParam(encodeComputersParam(choices));
  assert.deepEqual(back.map((c) => [c.machine, c.time_zone]), [[{ kind: "home" }, "Asia/Makassar"], [{ kind: "fixed", machine_id: "mac", name: "MacBook" }, "Europe/Berlin"]]);
  assert.deepEqual(parseComputersParam("not json"), []);
  assert.deepEqual(parseComputersParam(JSON.stringify([{ machine: { kind: "bogus" }, time_zone: "UTC" }, { machine: { kind: "any" } }])), []);
});
