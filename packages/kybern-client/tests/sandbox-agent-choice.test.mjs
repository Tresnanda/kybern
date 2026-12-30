import assert from "node:assert/strict";
import test from "node:test";
import {
  modelStays,
  sandboxAgent,
  sandboxAgentAfterComputerPick,
  sandboxCatalog,
  sandboxModelChoice,
  sandboxProviders,
  sandboxSignInRows,
  sandboxSignInsMissing,
  signInsWithModels,
  terminalAgentClis,
  threadSignInRows,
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

// ---- one of two sign-ins ----

const at = (service, service_has, through = "service") => ({ service, through, ...(service_has === undefined ? {} : { service_has }) });
const boat = { id: "boat", sign_ins_bring_others: true };
const instabox = { id: "instabox" };
const rows = (more, signIns = [signIn("claude-code", { status: "signed_in", services: [at("boat", true), at("instabox", true)] })]) =>
  sandboxSignInRows({ signIns, service: instabox, settings: {}, projectId: "p1", ...more });
const shown = (all) => (all["claude-code"] ?? []).map((row) => [row.name, row.selected]);

test("an agent with both sign-ins has two rows, and the settings' one is selected until another is chosen", () => {
  assert.deepEqual(shown(rows({})), [["instabox", true], ["Kybern", false]]);
  const kyberns = [signIn("claude-code", { status: "signed_in", prefer: "kybern", services: [at("instabox", true, "kybern")] })];
  assert.deepEqual(shown(rows({}, kyberns)), [["instabox", false], ["Kybern", true]]);
  assert.deepEqual(shown(rows({ chosen: { "claude-code": "service" } }, kyberns)), [["instabox", true], ["Kybern", false]]);
  assert.deepEqual(shown(rows({ chosen: { "claude-code": "kybern" } })), [["instabox", false], ["Kybern", true]]);
});

test("one sign-in, or one the service only might have, is one row", () => {
  for (const more of [
    { status: "signed_out", services: [at("instabox", true)] },
    { status: "expired", services: [at("instabox", true)] },
    { status: "signed_in", services: [at("instabox", false, "kybern")] },
    { status: "signed_in", services: [at("instabox", undefined, "kybern")] },
    { status: "signed_in", services: [at("boat", true)] },
    { status: "signed_in" },
  ]) assert.deepEqual(rows({}, [signIn("claude-code", more)]), {}, JSON.stringify(more));
});

test("a service whose sign-ins bring GitHub offers them only where GitHub is allowed", () => {
  const names = (settings) => shown(rows({ service: boat, settings })).map(([name]) => name);
  assert.deepEqual(names({}), ["Boat", "Kybern"]);
  assert.deepEqual(names({ github: false }), []);
  assert.deepEqual(names({ github: false, github_projects: { p1: true } }), ["Boat", "Kybern"]);
  assert.deepEqual(names({ github_projects: { p1: false } }), []);
  assert.deepEqual(shown(rows({ settings: { github: false } })).length, 2, "instabox's bring nothing else");
});

test("a thread shows the sign-in that was chosen for it, and nothing when nobody chose", () => {
  const thread = (sandbox) => ({ provider: { kind: "claude-code", instance: "default" }, sandbox });
  assert.deepEqual(shown(threadSignInRows(thread({ service: "instabox", sign_in: "service" }))), [["instabox", true]]);
  assert.deepEqual(shown(threadSignInRows(thread({ service: "instabox", sign_in: "kybern" }))), [["Kybern", true]]);
  assert.deepEqual(threadSignInRows(thread({ service: "instabox" })), {});
  assert.deepEqual(threadSignInRows(thread(null)), {});
});

test("the models are those of the chosen sign-in", () => {
  const entry = signIn("claude-code", {
    status: "signed_in", services: [at("instabox", true)], models: [opus], default_model: "opus",
    models_by: [{ service: "instabox", models: [opus], default_model: "opus" }, { models: [sonnet] }],
  });
  const read = (chosen, one = entry) => signInsWithModels([one], rows({ chosen: { "claude-code": chosen } }, [one]))[0];
  assert.deepEqual([read("service").models, read("service").default_model], [[opus], "opus"]);
  assert.deepEqual([read("kybern").models, read("kybern").default_model], [[sonnet], undefined]);
  // Only the other one has reported: the computer's list, not that one.
  assert.equal(read("kybern", { ...entry, models_by: [entry.models_by[0]] }).models, undefined);
  assert.deepEqual(read("kybern", { ...entry, models_by: undefined }).models, [opus]);
  assert.equal(modelStays(entry, { from: "kybern" }, "opus"), false);
  assert.equal(modelStays(entry, { from: "kybern" }, "sonnet"), true);
  assert.equal(modelStays({ ...entry, models_by: undefined }, { from: "kybern" }, "opus"), true);
});
