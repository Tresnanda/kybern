// Grok Build is one agent whatever a daemon calls it: one row, the modes a conversation really has, the right key variable.
import assert from "node:assert/strict";
import test from "node:test";
import { grokBuildKeyVariable, namedAgents, oneGrokBuild, sessionPermissionModes } from "../src/grokBuild.ts";
import { findModel, favoriteMatches, plainModelId } from "../src/models.ts";
import { describeProblem, describeTurnFailure } from "../src/problems.ts";

const agent = (kind, available, display_name = kind) => ({ kind, available, display_name });
const kinds = (items) => items.map((item) => item.kind);

test("an older daemon's two kinds are one row: the usable one, else the one in use, else cursor", () => {
  const both = (cursor, grok) => [agent("codex", true), agent("cursor", cursor), agent("pi", true), agent("grok-build", grok)];
  assert.deepEqual(kinds(oneGrokBuild(both(false, true))), ["codex", "pi", "grok-build"]);
  assert.deepEqual(kinds(oneGrokBuild(both(true, false), { current: "grok-build" })), ["codex", "cursor", "pi"]);
  assert.deepEqual(kinds(oneGrokBuild(both(true, true), { current: "grok-build" })), ["codex", "pi", "grok-build"]);
  assert.deepEqual(kinds(oneGrokBuild(both(true, true), { current: "codex" })), ["codex", "cursor", "pi"]);
  assert.deepEqual(kinds(oneGrokBuild(both(false, false))), ["codex", "cursor", "pi"]);
  assert.deepEqual(kinds(oneGrokBuild([agent("grok-build", false)])), ["grok-build"]);
  assert.equal(namedAgents([agent("cursor", true, "Cursor")])[0].display_name, "Grok Build");
});

test("an SDK conversation keeps its two modes and a Cursor CLI one has all four; a new one follows the agent", () => {
  assert.deepEqual(sessionPermissionModes("cursor", "cursor-sdk:a1"), ["auto", "full-access"]);
  assert.equal(sessionPermissionModes("cursor", "0199-session").length, 4);
  assert.equal(sessionPermissionModes("cursor", null), null);
  assert.equal(sessionPermissionModes("codex", "0199-session"), null);
});

test("an xAI key goes into its own variable, any other key into Cursor's", () => {
  assert.equal(grokBuildKeyVariable(" xai-abc "), "XAI_API_KEY");
  for (const key of ["key_abc", "grok_abc", "crsr_abc"]) assert.equal(grokBuildKeyVariable(key), "CURSOR_API_KEY");
});

test("a selector stored by the SDK finds the plain model, and stays readable without it", () => {
  const stored = `cursor-model:${Buffer.from(JSON.stringify({ id: "grok-4.7", params: [{ id: "effort", value: "high" }] })).toString("base64url")}`;
  const row = { id: "grok-4.7", display_name: "Grok 4.7" };
  assert.equal(findModel([row], stored), row);
  assert.ok(favoriteMatches({ id: stored }, row));
  assert.equal(plainModelId(stored), "grok-4.7");
  assert.equal(findModel([{ id: "other", display_name: "Other" }], stored), undefined);
});

test("an old install asks for version 2 under every name a daemon uses", () => {
  for (const subject of ["grok", "cursor", "cursor-agent"]) {
    const problem = { kind: "update_needed", subject };
    const turn = describeTurnFailure({ error: "old", problem }, { provider: "cursor" });
    assert.equal(turn.title, "Update Grok Build to version 2");
    assert.equal(turn.action.id, "update_agent");
    const view = describeProblem({ message: "old", data: { problem } }, { action: "sign in" });
    assert.equal(view.title, "Update Grok Build to version 2");
    assert.equal(view.action.id, "update_agent");
  }
  assert.match(describeProblem({ message: "x", data: { problem: { kind: "update_needed" } } }, { action: "open it" }).title, /^Update Kybern/);
});
