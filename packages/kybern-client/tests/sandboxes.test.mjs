import assert from "node:assert/strict";
import test from "node:test";
import {
  deleteSandboxCopy, deleteSandboxLabel, namedThreads, sandboxEnvCardInput, sandboxLabel, sandboxPrice, sandboxSentence, sandboxServiceName, sandboxSetupCardInput, sandboxStartingLine, sandboxThreadState, shortSandboxName, threadFolder,
} from "../src/sandboxes.ts";

test("one live line says what a sandbox does while it starts", () => {
  const line = (step) => sandboxStartingLine({ step }, "claude-code");
  assert.equal(line("waking"), "Waking the sandbox…");
  assert.equal(line("copying_project"), "Copying your project…");
  assert.equal(line("installing_agent"), "Installing Claude Code…");
  assert.equal(line("signing_in"), "Signing in to Claude Code…");
  // Before the first step, and a step this version doesn't know.
  assert.equal(line(null), "Starting the sandbox…");
  assert.equal(line("warming_up"), "Starting the sandbox…");
  // Only where the steps really run: a copy of the prepared sandbox has them behind it.
  assert.equal(line("setting_up"), "Setting up the project…");
  assert.match(sandboxStartingLine({ step: "setting_up", slow_start: true }, "codex"), /can take a minute/);
  assert.equal(sandboxStartingLine({ step: "connecting", slow_start: true }, "codex"), line("connecting"));
});

test("copying skills counts only while there is something to count", () => {
  const skills = (progress) => sandboxStartingLine({ step: "copying_skills", progress }, "claude-code");
  assert.equal(skills(undefined), "Copying your skills…");
  assert.equal(skills({ done: 0, total: 190 }), "Copying your skills…", "no count before the first arrives");
  assert.equal(skills({ done: 40, total: 190 }), "Copying your skills… 40 of 190");
  assert.equal(skills({ done: 190, total: 190 }), "Copying your skills…", "never a finished count while the line is still up");
});

test("a starting sandbox says Starting in lists, not Working", () => {
  const starting = { status: "idle", provider: { kind: "codex" }, sandbox: { stage: "starting", step: "copying_skills", since: "", state: "awake", service: "boat" } };
  assert.deepEqual(sandboxThreadState(starting), { group: "working", word: "Starting", urgent: false });
});

test("a waiting question outranks whatever the sandbox does", () => {
  const thread = (status, stage) => ({ status, provider: { kind: "codex" }, sandbox: { stage, since: "", state: "awake", service: "boat" } });
  assert.deepEqual(sandboxThreadState(thread("awaiting-approval", "starting")), { group: "needs", word: "Waiting for your answer", urgent: true });
  assert.equal(sandboxThreadState(thread("idle", "idle")).urgent, false);
  assert.equal(sandboxThreadState(thread("failed", "idle")).urgent, true);
  assert.equal(sandboxThreadState(thread("idle", "deleted")), null);
  // An agent that is done reports to the thread that started it, so nobody waits for the person.
  assert.deepEqual(sandboxThreadState({ ...thread("idle", "idle"), delegation: { parent_thread_id: "lead" } }), { group: "working", word: "Awake", urgent: false });
});

test("deleting names every thread and says what is kept", () => {
  const one = deleteSandboxCopy(["Fix login"], 0);
  assert.equal(one.title, "Delete this sandbox?");
  assert.match(one.body, /^“Fix login” runs in it\. The conversation and the saved work are kept\./);
  const two = deleteSandboxCopy(["Fix login", ""], 1);
  assert.equal(two.title, "Delete the sandbox of 2 threads?");
  assert.match(two.body, /^“Fix login” and “Untitled” run in it\. Kybern saves their work first\. Reply to continue in a new sandbox\.$/);
  const named = deleteSandboxCopy(["Fix login", "Tests"], 0, "acme-web-2");
  assert.equal(named.title, "Delete acme-web-2?");
  assert.match(named.body, /^“Fix login” and “Tests” run in it\. The conversations and the saved work are kept\./);
  assert.equal(namedThreads(["A", "B", "C", "D", "E"]), "“A”, “B” and 3 others");
});

test("a sandbox goes by its name, and by its service while it has none", () => {
  const box = { service: "boat", stage: "asleep", name: "acme-web-2" };
  assert.equal(sandboxLabel(box), "acme-web-2");
  assert.equal(sandboxSentence(box), "acme-web-2 at Boat, asleep");
  assert.equal(deleteSandboxLabel(box), "Delete acme-web-2…");
  const old = { service: "boat", stage: "idle" };
  assert.deepEqual([sandboxLabel(old), sandboxSentence(old), deleteSandboxLabel(old)], ["Boat", "Sandbox at Boat", "Delete sandbox…"]);
  // The number at the end is what tells a project's sandboxes apart.
  assert.equal(deleteSandboxLabel({ name: "acme-marketing-website-1" }), "Delete acme-marketing-website-1…");
  assert.equal(deleteSandboxLabel({ name: "acme-marketing-website-next-12" }), "Delete acme-marketing-…-next-12…");
  assert.equal(shortSandboxName("acme-marketing-website-next-12", 24).length, 24);
});

test("prices line up in cents and an unknown one is left out", () => {
  assert.equal(sandboxPrice({ price_micros_per_hour: 331_000, currency: "USD" }), "$0.33 an hour");
  assert.equal(sandboxPrice({ price_micros_per_hour: 16_800, currency: "USD" }), "$0.017 an hour");
  const sizes = [{ price_micros_per_hour: 82_800 }, { price_micros_per_hour: 331_000 }, {}];
  assert.deepEqual(sizes.map((size) => sandboxPrice(size, sizes)), ["$0.083 an hour", "$0.331 an hour", null], "prices shown together have the same digits");
  assert.equal(sandboxPrice({}), null);
  assert.equal(sandboxPrice({ price_micros_per_hour: 1, currency: "not a currency" }), null);
});

test("cards are recognised by their tool, and a thread's folder is the one in its sandbox", () => {
  assert.equal(sandboxEnvCardInput({ tool_name: "kybern_sandbox_env_files", input: { env_files: [] } })?.env_files.length, 0);
  assert.equal(sandboxEnvCardInput({ tool_name: "kybern_sandbox_env_files", input: null }), null);
  assert.equal(sandboxSetupCardInput({ tool_name: "kybern_sandbox_env_files", input: { steps: [] } }), null);
  assert.equal(threadFolder({ cwd: "/home/me/web", sandbox: null }), "/home/me/web");
  assert.equal(threadFolder({ cwd: "sandbox", sandbox: { checkout: "/work/web" } }), "/work/web");
  assert.equal(threadFolder({ cwd: "sandbox", sandbox: {} }), "");
  assert.equal(sandboxServiceName("newcomer"), "newcomer");
});
