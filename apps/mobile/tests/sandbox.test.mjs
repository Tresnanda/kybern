import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { sandboxEnvCardInput, sandboxPlaceholder, sandboxSetupCardInput } from "../../../packages/kybern-client/src/sandboxes.ts";
import { rowStatus, sandboxFailedNow, shelfOf } from "../src/features/inboxModel.ts";
import { kybernsSignIn, problemModel } from "../src/state/problems.ts";
import { hasBranchMark } from "../src/state/rowPreview.ts";
import * as sandbox from "../src/state/sandbox.ts";
import { serviceTileLook } from "../src/ui/serviceTileLook.ts";
import { groupSandboxAgents } from "../../../packages/kybern-client/src/sandboxAgents.ts";
import { threadRow } from "../src/state/agents.ts";
import { AT, agentsSummary, agentThreads, envCard, setupCard, stages, thread } from "./sandbox-fixtures.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const queued = (id, thread_id = "s-asleep") => ({ id, thread_id, message: { parts: [{ type: "text", text: id }] } });

test("the bundled marks are the desktop's own files", () => {
  const marks = JSON.parse(read("../src/generated/service-marks.json"));
  assert.deepEqual(Object.keys(marks).sort(), ["boat", "instabox"]);
  for (const [name, svg] of Object.entries(marks)) {
    assert.equal(svg, read(`../../gpuix/src/assets/sandboxes/${name}.svg`).trim());
    assert.ok(serviceTileLook(name, 16).mark);
  }
  assert.deepEqual(serviceTileLook("boat", 16).glyph, 12, "a small tile gives the mark more room");
  assert.equal(serviceTileLook("boat", 40).glyph, 24);
  assert.equal(serviceTileLook("someone-new", 16).mark, null);
});

test("a row says what the sandbox does, and asleep is neither offline nor an error", () => {
  const text = Object.fromEntries(Object.entries(stages).map(([stage, value]) => [stage, sandbox.sandboxRowText(value)]));
  assert.deepEqual(text, {
    starting: "Starting",
    working: "shop-1",
    idle: "instabox",
    asleep: "shop-1 · Asleep",
    saving: "shop-3 · Saving",
    deleted: "Boat · Deleted",
    failed: "instabox · Couldn’t start",
  });
  assert.equal(sandbox.sandboxSpoken(stages.asleep.sandbox), "shop-1 at Boat, asleep");
  assert.equal(sandbox.sandboxSpoken(stages.idle.sandbox), "Sandbox at instabox");
  assert.equal(sandbox.sandboxRowText({ ...stages.starting, status: "awaiting-approval" }), "shop-1 · Starting", "the card is what it waits for");
  const working = (t) => t.status === "running" || sandbox.sandboxStarting(t);
  const status = (t, signals = {}) => rowStatus(t, signals, working(t));
  assert.equal(status(stages.asleep), null, "asleep shows the time, like any quiet thread");
  assert.equal(shelfOf(stages.asleep, {}, working), "recent");
  assert.equal(shelfOf(stages.starting, {}, working), "running");
  assert.equal(shelfOf(stages.failed, {}, working), "attention");
  assert.equal(status(stages.failed), "failed");
  assert.equal(status(stages.failed, { attentionDismissals: { "s-failed": 10 } }), null, "waved off until something new happens");
  assert.equal(sandboxFailedNow({ ...stages.failed, last_seq: 11 }, { attentionDismissals: { "s-failed": 10 } }), true);
  assert.equal(status({ ...stages.failed, status: "archived" }), null);
  assert.equal(hasBranchMark(stages.idle), false);
  assert.equal(hasBranchMark({ worktree: stages.idle.worktree }), true);
});

test("the composer says what a reply does", () => {
  assert.equal(sandboxPlaceholder(stages.asleep.sandbox), "Reply to wake the sandbox");
  assert.equal(sandboxPlaceholder(stages.deleted.sandbox), "Reply to continue in a new sandbox");
  assert.equal(sandboxPlaceholder(stages.idle.sandbox), undefined);
});

test("a message that waits for the sandbox is a bubble with one live line", () => {
  assert.deepEqual(Object.fromEntries(Object.entries(stages).map(([stage, t]) => [stage, sandbox.waitsForSandbox(t)])), {
    starting: true, working: false, idle: false, asleep: true, saving: true, deleted: true, failed: true,
  });
  assert.equal(sandbox.waitsForSandbox({ sandbox: null }), false);
  assert.equal(sandbox.sandboxWaitLine(stages.starting, false), "Copying your project…");
  assert.equal(sandbox.sandboxWaitLine(stages.asleep, false), null, "asleep and nothing asked: still");
  assert.equal(sandbox.sandboxWaitLine(stages.asleep, true), "Waking the sandbox…");
  assert.equal(sandbox.sandboxWaitLine(stages.deleted, true), "Starting the sandbox…");
  assert.equal(sandbox.sandboxWaitLine(stages.failed, true), null);
  assert.equal(sandbox.sandboxWaitLine(stages.working, true), null);

  const project = sandbox.createWaitingSends();
  const own = [{ id: "m-own", threadId: "s-asleep", message: queued("m-own").message, at: "", delivery: "send", state: "accepted" }];
  const one = queued("m1");
  assert.equal(project([], own, ""), own);
  const first = project([queued("m-own"), one], own, "t1");
  assert.deepEqual(first.map((send) => send.id), ["m-own"], "the phone's own send isn't there twice, and the next one waits in the queue");
  assert.equal(project([queued("m-own"), one], own, "t2"), first, "the same messages keep the same rows");
  const behind = project([one, queued("m-own")], own, "t3");
  assert.deepEqual(behind.map((send) => send.id), ["m1"], "only the first stands in the conversation");
  const failedOwn = [{ ...own[0], state: "failed" }];
  assert.deepEqual(project([one, queued("m-own")], failedOwn, "t3").map((send) => send.id), ["m-own", "m1"], "a failed send stays where it can be retried");
  const edited = project([{ ...one, message: { parts: [{ type: "text", text: "new words" }] } }], [], "t2");
  assert.equal(edited[0].message.parts[0].text, "new words");
});

test("a failed sandbox keeps the message and names the computer it can go on on", () => {
  const options = { waiting: true, computer: "Studio" };
  const failed = sandbox.failedSandbox(stages.failed, options);
  assert.equal(failed.problem.title, "instabox no longer accepts Kybern's connection");
  assert.equal(failed.problem.body, "Approve Kybern there again. Do this in Kybern on Studio. Your message is kept.");
  assert.equal(failed.problem.detail, "401 from the service");
  assert.deepEqual([failed.problem.actions, failed.again, failed.runThere], [[], "Try again", "Run on Studio"], "the phone never connects a service");
  const bare = sandbox.failedSandbox(thread("x", "x", { stage: "failed" }), { waiting: false });
  assert.equal(bare.runThere, "Run on your computer");
  assert.doesNotMatch(bare.problem.title + bare.problem.body, /sandbox_|undefined|message is kept/);
  const kept = thread("y", "y", { stage: "failed", problem: { kind: "offline", subject: "sandbox_unreachable", title: "This sandbox can't be reached", hint: "Kybern keeps trying. Your messages are kept." } });
  assert.equal(sandbox.failedSandbox(kept, options).problem.body, "Kybern keeps trying. Your messages are kept.", "said once");
});

test("a vanished sandbox says what went with it, and nothing when nothing did", () => {
  const { sandbox: gone } = stages.deleted;
  assert.equal(sandbox.lostSandbox(gone, undefined, "Studio"), null);
  assert.equal(sandbox.lostSandbox(gone, { found_at: AT, work_lost: false }, "Studio"), null);
  const lost = sandbox.lostSandbox(gone, { found_at: AT, work_lost: true, since: AT }, "Studio");
  assert.match(lost.problem.body, /^What the agent did after .+ is lost\. Everything before that is saved on Studio\.$/);
  assert.equal(lost.runThere, "Run on Studio");
});

test("a sandbox's problems speak of the computer by name and never of machines being offline", () => {
  const model = (problem) => problemModel(Object.assign(new Error("raw"), { data: { problem } }), { action: "open that folder", machine: "Studio" });
  const asleep = model({ kind: "offline", subject: "sandbox_asleep", title: "This sandbox is asleep", hint: "Send a message to wake it." });
  assert.deepEqual([asleep.title, asleep.body, asleep.tone, asleep.icon, asleep.actions], ["This sandbox is asleep", "Send a message to wake it.", "neutral", "moon", []]);
  const away = model({ kind: "offline", subject: "sandbox_unreachable", title: "This sandbox can't be reached", hint: "Kybern keeps trying. Your messages are kept." });
  assert.notEqual(away.icon, "wifi.slash");
  assert.deepEqual(away.actions.map((action) => action.id), ["retry"]);
  const no = model({ kind: "invalid_input", subject: "sandbox_unsupported", title: "This isn't possible in a sandbox yet", hint: "Use a thread that runs on this computer for it." });
  assert.equal(no.body, "Use a thread that runs on Studio for it.");
  assert.deepEqual(no.actions, []);
  const signIn = model({ kind: "signed_out", subject: "sandbox_agent_signed_out", title: "Sign in to Claude for sandboxes", hint: "Sign in once and every sandbox uses it. Then try again.", action: { id: "sandbox_sign_in", label: "Sign in" } });
  assert.match(signIn.body, /Do this in Kybern on Studio\.$/);
  // Kybern has a sign-in there that only has to be chosen, which the phone does itself.
  const ended = { kind: "signed_out", subject: "sandbox_agent_signed_out", title: "Claude Code's sign-in at Boat has ended", hint: "Go on with Kybern's sign-in, or sign in again at Boat and send your message again.", action: { id: "sandbox_sign_in", label: "Use Kybern's sign-in", params: { agent: "claude-code", service_ended: "Boat", prefer: "kybern" } } };
  assert.equal(model(ended).body, ended.hint);
  assert.deepEqual(kybernsSignIn(ended), { agent: "claude-code", label: "Use Kybern's sign-in" });
  assert.equal(kybernsSignIn({ ...ended, action: { ...ended.action, params: { agent: "claude-code" } } }), null);
  assert.deepEqual(signIn.actions.map((action) => action.id), ["retry"], "the phone never signs in on a computer");
});

test("the menu sleeps and deletes only what is there", () => {
  const offered = (check) => Object.keys(stages).filter((stage) => check(stages[stage]));
  assert.deepEqual(offered(sandbox.offersSleep), ["working", "idle"]);
  assert.deepEqual(offered(sandbox.offersDelete), ["starting", "working", "idle", "asleep"]);
});

test("the cards answer with what the daemon takes", () => {
  const env = sandboxEnvCardInput(envCard);
  assert.deepEqual(sandbox.envCardAnswer(env, ["apps/web/.env.local", "elsewhere"]), { decision: "submit", response: { env_files: ["apps/web/.env.local"] } });
  assert.deepEqual([sandbox.envCopyLabel(1), sandbox.envCopyLabel(2)], ["Copy 1 file", "Copy 2 files"]);
  const setup = sandboxSetupCardInput(setupCard);
  assert.deepEqual(sandbox.setupCardAnswer(setup), { decision: "submit", response: { steps: setup.steps } });
});

test("a sandbox that isn't up says so where its files would be", () => {
  assert.equal(sandbox.sandboxClosed(stages.working.sandbox), null);
  assert.equal(sandbox.sandboxClosed(stages.idle.sandbox), null);
  assert.equal(sandbox.sandboxClosed(null), null);
  assert.deepEqual(sandbox.sandboxClosed(stages.asleep.sandbox), { title: "The sandbox is asleep", detail: "Reply in the thread to wake it." });
});

test("agents at work stand under their sandbox, those of an agent included", () => {
  const now = Date.parse(AT);
  const known = new Map(agentThreads(now).map((child) => [child.id, child]));
  const groups = groupSandboxAgents(agentsSummary, known);
  assert.deepEqual(groups.map((group) => [group.title, group.agents.map((agent) => agent.id)]), [
    ["acme-web-6", ["a-cart", "a-pay", "a-coupons"]],
    ["acme-web-7", ["a-browser", "a-speed"]],
  ]);
  assert.match(threadRow(known.get("a-pay"), now).subtitle, /^Needs approval/);
});

test("a pull request's headings stay below its title, and code keeps its marks", () => {
  assert.equal(sandbox.quietHeadings("## What changed\n\n- one\n### **Why** ##"), "**What changed**\n\n- one\n**Why**");
  assert.equal(sandbox.quietHeadings("```sh\n# install\n```\n# Then"), "```sh\n# install\n```\n**Then**");
  assert.equal(sandbox.quietHeadings("#12 is fixed"), "#12 is fixed");
});
