import assert from "node:assert/strict";
import test from "node:test";
import {
  sandboxAgent,
  sandboxAgentAfterComputerPick,
  sandboxCatalog,
  sandboxModelChoice,
  sandboxProviders,
  sandboxSignInsMissing,
  terminalAgentClis,
} from "../src/sandboxAgentChoice.ts";

const signIn = (agent, more = {}) => ({ agent, status: "signed_out", methods: ["browser"], ...more });
const claude = signIn("claude-code", { status: "signed_in" });
const codex = signIn("codex");
const pi = signIn("pi", { services: [{ service: "boat", through: "service" }] });
const list = [claude, codex, pi];

const opus = { id: "opus", display_name: "Opus", efforts: ["low", "high"] };
const sonnet = { id: "sonnet", display_name: "Sonnet" };
const home = [
  { kind: "claude-code", display_name: "Claude Code", available: true, supported_permission_modes: ["supervised", "full-access"], supports_fork: true, supports_model_switch: true, models: [opus, sonnet], instances: ["default", "work"] },
  { kind: "grok", display_name: "Grok Build", available: true, supported_permission_modes: ["supervised"], supports_fork: false, supports_model_switch: true, models: [], instances: ["default"] },
  { kind: "pi", display_name: "pi", available: false, supported_permission_modes: [], supports_fork: false, supports_model_switch: false, models: [], instances: [] },
];

test("a sandbox lists each agent of the daemon's list once, available whatever the computer has installed", () => {
  const providers = sandboxProviders(list, home);
  assert.deepEqual(providers.map((p) => [p.kind, p.display_name, p.available, p.instances]), [
    ["claude-code", "Claude Code", true, ["default"]],
    ["codex", "Codex", true, ["default"]],
    ["pi", "pi", true, ["default"]],
  ]);
  // Grok Build can't run in a sandbox, though the computer has it.
  assert.ok(!providers.some((p) => p.kind === "grok"));
  // A mode list the computer doesn't know (pi isn't installed there) offers every mode.
  assert.deepEqual(providers[2].supported_permission_modes, ["supervised", "accept-edits", "auto", "full-access"]);
  assert.deepEqual(providers[0].supported_permission_modes, ["supervised", "full-access"]);
});

test("models: the sandbox's own list, else the computer's, else none", () => {
  const own = [{ id: "haiku", display_name: "Haiku" }, sonnet];
  assert.deepEqual(sandboxCatalog({ models: own, default_model: "sonnet" }, home[0]).map((m) => [m.id, m.is_default]), [["haiku", false], ["sonnet", true]]);
  assert.deepEqual(sandboxCatalog({ models: own }, home[0]), own);
  assert.deepEqual(sandboxCatalog(undefined, home[0]), [opus, sonnet]);
  assert.deepEqual(sandboxCatalog({}, undefined), []);
  assert.deepEqual(sandboxProviders([codex], home)[0].models, []);
});

test("the agent: the sandbox's own choice, else the computer's, else the first signed in", () => {
  assert.equal(sandboxAgent({ chosen: "codex", computer: "claude-code", signIns: list }), "codex");
  assert.equal(sandboxAgent({ computer: "claude-code", signIns: list }), "claude-code");
  // Grok Build can't go: the agent last used in a sandbox takes its place.
  assert.equal(sandboxAgent({ chosen: "pi", computer: "grok", signIns: list }), "pi");
  assert.equal(sandboxAgent({ chosen: "grok", computer: "grok", signIns: [codex, claude] }), "claude-code");
  // Signed in at the service counts.
  assert.equal(sandboxAgent({ computer: "grok", signIns: [codex, pi], service: "boat" }), "pi");
  assert.equal(sandboxAgent({ computer: "grok", signIns: [codex] }), "codex");
  assert.equal(sandboxAgent({ computer: "grok", signIns: [] }), null);
});

test("a computer pick carries over to sandboxes only when it can run there", () => {
  assert.equal(sandboxAgentAfterComputerPick("codex", list), "codex");
  assert.equal(sandboxAgentAfterComputerPick("grok", list), undefined);
});

test("who waits for a sign-in, by service", () => {
  assert.deepEqual(sandboxSignInsMissing(list), ["codex", "pi"]);
  assert.deepEqual(sandboxSignInsMissing(list, "boat"), ["codex"]);
  // A service that can't say what it has might have one: not signed out.
  assert.deepEqual(sandboxSignInsMissing([signIn("codex", { services: [{ service: "instabox", through: "nobody" }] })], "instabox"), []);
});

test("a model carried from the computer falls back to the default where the sandbox lacks it", () => {
  const catalog = [opus];
  assert.deepEqual(sandboxModelChoice({ computer: { model: "opus", effort: "high" }, catalog }), { model: "opus", effort: "high" });
  assert.deepEqual(sandboxModelChoice({ computer: { model: "opus", effort: "max" }, catalog }), { model: "opus" });
  assert.deepEqual(sandboxModelChoice({ computer: { model: "sonnet", effort: "high" }, catalog }), {});
  assert.deepEqual(sandboxModelChoice({ computer: { model: "opus" }, catalog: [] }), {});
  // One chosen in the sandbox's list stands, a typed ID too.
  assert.deepEqual(sandboxModelChoice({ sandbox: { model: "my-own-id" }, computer: { model: "opus" }, catalog }), { model: "my-own-id" });
  assert.deepEqual(sandboxModelChoice({ catalog }), {});
});

test("a sandbox thread's terminal offers none of this computer's agent CLIs", () => {
  const installed = [{ kind: "codex", available: true, binary_path: "/usr/local/bin/codex" }, { kind: "pi", available: false }];
  assert.deepEqual(terminalAgentClis(installed, false).map((p) => p.kind), ["codex"]);
  assert.deepEqual(terminalAgentClis(installed, true), []);
});
