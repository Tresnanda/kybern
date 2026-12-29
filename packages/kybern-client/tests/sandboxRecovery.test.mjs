import assert from "node:assert/strict";
import test from "node:test";
import { deleteSandboxAsk, deleteSandboxAskAgain, leaveUnsavedAsk, sandboxCardSays, sandboxFailure, sandboxLostCopy } from "../src/sandboxRecovery.ts";
import { SANDBOX_SUBJECTS } from "../src/types.ts";

const refused = {
  kind: "signed_out", subject: SANDBOX_SUBJECTS.keyRefused, title: "instabox no longer accepts Kybern's connection", hint: "Approve Kybern there again.",
  action: { id: "sandbox_settings", label: "Connect again", params: { service: "instabox" } }, secondary: { id: "sandbox_retry", label: "Try again" },
};

test("the fix comes first here, and is only said where this client can't do it", () => {
  const here = sandboxFailure(refused, { waiting: true });
  assert.deepEqual([here.fix?.label, here.again.label, here.runHere.label], ["Connect again", "Try again", "Run on this computer"]);
  assert.equal(here.view.body, "Approve Kybern there again. Your message is kept.");
  // Once it is connected again the old words are wrong, and trying again is all that is left.
  const fixed = sandboxFailure(refused, { waiting: true, fixed: true });
  assert.equal(fixed.fix, null);
  assert.deepEqual([fixed.view.title, fixed.view.body], ["The sandbox hasn’t started yet", "Your message is kept."]);
  const phone = sandboxFailure(refused, { waiting: true, computer: "Studio" });
  assert.equal(phone.fix, null);
  assert.equal(phone.runHere.label, "Run on Studio");
  assert.equal(phone.view.body, "Approve Kybern there again. Do this in Kybern on Studio. Your message is kept.");
});

test("the message is said to be kept once, and not when none waits", () => {
  const notReady = { kind: "internal", subject: SANDBOX_SUBJECTS.notReady, title: "Kybern couldn't get this sandbox ready", hint: "Try again; your messages are kept." };
  assert.equal(sandboxFailure(notReady, { waiting: true }).view.body, "Try again; your messages are kept.");
  assert.doesNotMatch(sandboxFailure({ kind: "internal", subject: SANDBOX_SUBJECTS.noCapacity }, { waiting: false }).view.body, /kept/);
});

test("work is left in a sandbox only after a question that says since when, on the right computer", () => {
  const problem = { kind: "conflict", subject: SANDBOX_SUBJECTS.unsaved, hint: "What the agent did after 28 December at 14:03 isn't on this computer, and would be deleted with the sandbox." };
  const ask = leaveUnsavedAsk({ data: { problem } }, "Studio");
  assert.equal(ask.title, "Run on Studio without the latest work?");
  assert.equal(ask.body, "What the agent did after 28 December at 14:03 isn't on Studio, and would be deleted with the sandbox.");
  assert.equal(leaveUnsavedAsk({ data: { problem: { ...problem, subject: SANDBOX_SUBJECTS.unsupported } } }), null);
});

test("a vanished sandbox says what was lost, and nothing when nothing was", () => {
  const since = new Date(2026, 11, 28, 14, 3).toISOString();
  assert.equal(sandboxLostCopy({ service: "boat" }, { found_at: since, work_lost: true, since }).body, "What the agent did after 28 December at 14:03 is lost. Everything before that is saved on this computer.");
  assert.equal(sandboxLostCopy({ service: "boat" }, { found_at: since, work_lost: true }, "Studio").body, "Nothing was saved on Studio yet, so what the agent did there is lost.");
  assert.equal(sandboxLostCopy({ service: "boat" }, { found_at: since, work_lost: false }), null);
  assert.equal(sandboxLostCopy({ service: "boat" }, undefined), null);
});

const at = (hour) => new Date(2026, 11, 28, hour, 3).toISOString();
const box = { id: "a", sandbox: { name: "acme-web-2" } };
const titles = { a: "Fix login", b: "Tests" };
const titleOf = (id) => titles[id];

test("deleting saves first; only a deletion that waits for work asks to go without it", () => {
  const unsaved_work = [{ thread_id: "a", saved_at: at(14) }];
  const first = deleteSandboxAsk(box, { threads: ["a", "b"], unsaved: ["a"], unsaved_work }, titleOf);
  assert.equal(first.title, "Delete acme-web-2?");
  assert.equal(first.body, "“Fix login” and “Tests” run in it. Kybern saves their work on this computer first. Reply to continue in a new sandbox.");
  assert.deepEqual(first.params, { thread_id: "a", threads: ["a", "b"] }, "nothing is given up that can be saved");
  assert.deepEqual(deleteSandboxAsk(box, { threads: [], unsaved: [] }, titleOf).params.threads, ["a"]);

  const without = deleteSandboxAsk(box, { threads: ["a"], unsaved: ["a"], unsaved_work, deleting: true }, titleOf, "Studio");
  assert.deepEqual([without.title, without.confirm], ["Delete acme-web-2 without saving?", "Delete without saving"]);
  assert.equal(without.body, "What the agent did after 28 December at 14:03 isn’t saved on Studio and will be lost.");
  assert.deepEqual(without.params.without_saving, unsaved_work);
  assert.equal(deleteSandboxAsk(box, { threads: ["a"], unsaved: ["a"], unsaved_work: [{ thread_id: "a" }], deleting: true }, titleOf).body, "Nothing is saved on this computer yet, so everything the agent did will be lost.");
});

test("with several threads every loss that is sent was named", () => {
  const unsaved_work = [{ thread_id: "a", saved_at: at(14) }, { thread_id: "b" }];
  const ask = deleteSandboxAsk(box, { threads: ["a", "b"], unsaved: ["a", "b"], unsaved_work, deleting: true }, titleOf);
  assert.equal(ask.body, "This isn’t saved on this computer and will be lost:\n“Fix login” after 28 December at 14:03\n“Tests” from the start");
  assert.deepEqual(ask.params.without_saving, unsaved_work);
});

test("a refusal asks again only when there is something it didn't name", () => {
  const asked = { thread_id: "a", threads: ["a"], without_saving: [{ thread_id: "a", saved_at: at(14) }] };
  const now = (unsaved_work, threads = ["a"]) => deleteSandboxAskAgain(asked, { threads, unsaved_work });
  assert.equal(now([{ thread_id: "a", saved_at: at(14) }]), false);
  assert.equal(now([{ thread_id: "a", saved_at: at(15) }]), false, "less would be lost");
  assert.equal(now([{ thread_id: "a", saved_at: at(13) }]), true);
  assert.equal(now([{ thread_id: "a" }]), true);
  assert.equal(now([{ thread_id: "b", saved_at: at(15) }], ["a", "b"]), true);
  assert.equal(now(undefined), false);
  assert.equal(deleteSandboxAskAgain({ thread_id: "a", threads: ["a"] }, { threads: ["a"], unsaved_work: [{ thread_id: "a" }] }), false, "it is saved first");
});

test("a loss is said once: by the card while there is one, else by the notice", () => {
  const notice = (work_lost) => ({ at: at(14), data: { kind: "sandbox", lost: { found_at: at(14), work_lost } } });
  const gone = { stage: "deleted", since: at(14) };
  assert.equal(sandboxCardSays(notice(true), gone), true);
  assert.equal(sandboxCardSays(notice(false), gone), false, "no card says that nothing was lost");
  assert.equal(sandboxCardSays(notice(true), { stage: "deleted", since: at(15) }), false, "another sandbox, deleted later");
  assert.equal(sandboxCardSays(notice(true), { stage: "failed", since: at(14), problem: { kind: "offline", subject: SANDBOX_SUBJECTS.noCapacity } }), false);
  assert.equal(sandboxCardSays({ at: at(14), data: { kind: "sandbox" } }, gone), false);
});
